import { ServiceError } from "../../errors";
import type { LinkedDocument, TrackerDocument } from "../types";
import type { ItsaplanClient } from "./client";

/**
 * itsaplan Docs linked to issues (FR-L10): read for a leaf's brief, written for its spec. Only
 * called when a brief is built or a spec is posted, never from the sync loop (NFR-2).
 */

/** Where a project's documents live: the API path key, and what its web links need. */
export interface DocumentsTarget {
  client: ItsaplanClient;
  /** The project's key or ref, as requests name it. */
  pathKey: string;
  /** The project's key, as its web pages name it. */
  projectKey: string;
  webBaseUrl: string;
  teamRef: string;
}

/** An issue as `GET /projects/:key/issues/:n` names it, with the issues above it. */
export interface IssueWithAncestors {
  id: number;
  identifier: string;
  /** From the top level down to the parent. */
  ancestors?: Array<{ id: number; identifier: string }>;
}

/** `GET /projects/:key/documents/for-issue/:issueId`: the documents the key can see. */
interface IssueDocumentLink {
  documentId: number;
  title: string;
  archived: boolean;
}

/** The documents linked to the issue, then to its parent, up to the top; each once. */
export async function linkedDocuments(
  t: DocumentsTarget,
  issue: IssueWithAncestors,
): Promise<LinkedDocument[]> {
  const base = `/projects/${encodeURIComponent(t.pathKey)}/documents`;
  const issues = [issue, ...(issue.ancestors ?? []).slice().reverse()];
  const lists = await Promise.all(
    issues.map((i) => t.client.get<IssueDocumentLink[]>(`${base}/for-issue/${i.id}`)),
  );
  const seen = new Map<number, { title: string; issueKey: string }>();
  lists.forEach((links, at) => {
    for (const link of links) {
      if (link.archived || seen.has(link.documentId)) continue;
      seen.set(link.documentId, { title: link.title, issueKey: issues[at]?.identifier ?? "" });
    }
  });
  const docs = await Promise.all(
    [...seen].map(async ([id, { title, issueKey }]) => {
      const doc = await t.client.get<DocumentState & { title: string; content: string }>(
        `${base}/${id}`,
      );
      const linked = { title: doc.title || title, url: documentUrl(t, id), content: doc.content };
      return { id, spec: specKey(doc), doc: { ...linked, issueKey } };
    }),
  );
  // An issue whose spec Doc could not be revised has a newer one (CDEN-197): only the newest
  // spec Doc of each issue reaches a brief, so a superseded spec never does.
  const newest = new Map<string, number>();
  for (const { id, spec } of docs) {
    if (spec && id > (newest.get(spec) ?? 0)) newest.set(spec, id);
  }
  return docs.filter(({ id, spec }) => !spec || newest.get(spec) === id).map(({ doc }) => doc);
}

/** What `GET /projects/:key/documents/:id` says about a Doc that decides how it is updated. */
interface DocumentState {
  version: number;
  isLocked?: boolean;
  metadata?: Record<string, unknown>;
}

/** The issue key a factory spec Doc is marked with, or null for any other Doc. */
function specKey(doc: DocumentState): string | null {
  const key = doc.metadata?.[SPEC_MARK];
  return typeof key === "string" ? key : null;
}

/** The `metadata` key that marks the factory's own spec Doc, with the issue key as its value. */
const SPEC_MARK = "codedenSpec";

/**
 * Create a document in the project and link it to the issue. With `spec`, the Doc is marked as the
 * factory's spec for the issue (`metadata.codedenSpec` = its key), and the newest unarchived Doc
 * linked to the issue that carries the same mark is updated in place instead (CDEN-180): itsaplan
 * keeps its earlier versions as revisions, and only the current one reaches a brief. Only the mark
 * counts, never the title, so a person's own Doc is never overwritten (CDEN-195). When that Doc
 * can't be updated, because a person locked it or it keeps changing under the update, the spec is
 * posted as a new Doc, which supersedes the old one in briefs (CDEN-197); the locked Doc is left
 * as it is.
 */
export async function attachDocument(
  t: DocumentsTarget,
  issue: { id: number; identifier: string },
  { spec, ...fields }: { title: string; content: string; spec?: boolean },
): Promise<TrackerDocument> {
  const base = `/projects/${encodeURIComponent(t.pathKey)}/documents`;
  const mark = spec ? { [SPEC_MARK]: issue.identifier } : undefined;
  const doc = mark ? { ...fields, metadata: mark } : fields;
  if (mark) {
    const links = await t.client.get<IssueDocumentLink[]>(`${base}/for-issue/${issue.id}`);
    const newestFirst = links
      .filter((l) => !l.archived)
      .sort((a, b) => b.documentId - a.documentId);
    for (const link of newestFirst) {
      const path = `${base}/${link.documentId}`;
      const current = await t.client.get<DocumentState>(path);
      if (specKey(current) !== issue.identifier) continue;
      if (await updateSpec(t, path, current, doc)) {
        return { title: doc.title, url: documentUrl(t, link.documentId) };
      }
      break;
    }
  }
  const created = await t.client.post<{ id: number }>(base, doc);
  await t.client.post(`${base}/${created.id}/issues`, { issueId: issue.id });
  return { title: doc.title, url: documentUrl(t, created.id) };
}

/**
 * Update the spec Doc at `path`; false when it is locked, or still changed elsewhere after one
 * re-read (a 409 each time), so the caller posts the spec as a new Doc (CDEN-197).
 */
async function updateSpec(
  t: DocumentsTarget,
  path: string,
  read: DocumentState,
  doc: { title: string; content: string; metadata?: Record<string, unknown> },
): Promise<boolean> {
  let current = read;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    if (current.isLocked) return false;
    try {
      // itsaplan replaces `metadata` on update: keep any other keys the Doc carries.
      await t.client.patch(path, {
        version: current.version,
        ...doc,
        metadata: { ...current.metadata, ...doc.metadata },
      });
      return true;
    } catch (error) {
      if (!(error instanceof ServiceError) || error.status !== 409) throw error;
    }
    current = await t.client.get<DocumentState>(path);
  }
  return false;
}

/** The document's page, `/<team>/<KEY>/docs/<id>` on the web origin. */
function documentUrl(t: DocumentsTarget, id: number): string {
  const web = t.webBaseUrl.replace(/\/+$/, "");
  return `${web}/${encodeURIComponent(t.teamRef)}/${encodeURIComponent(t.projectKey)}/docs/${id}`;
}
