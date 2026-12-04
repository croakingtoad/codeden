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
  return Promise.all(
    [...seen].map(async ([id, { title, issueKey }]) => {
      const doc = await t.client.get<{ title: string; content: string }>(`${base}/${id}`);
      return { title: doc.title || title, url: documentUrl(t, id), content: doc.content, issueKey };
    }),
  );
}

/** The `metadata` key that marks the factory's own spec Doc, with the issue key as its value. */
const SPEC_MARK = "codedenSpec";

/**
 * Create a document in the project and link it to the issue. With `spec`, the Doc is marked as the
 * factory's spec for the issue (`metadata.codedenSpec` = its key), and an unarchived Doc linked to
 * the issue that carries the same mark is updated in place instead (CDEN-180): itsaplan keeps its
 * earlier versions as revisions, and only the current one reaches a brief. Only the mark counts,
 * never the title, so a person's own Doc is never overwritten (CDEN-195).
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
    for (const link of links) {
      if (link.archived) continue;
      const { version, metadata } = await t.client.get<{
        version: number;
        metadata?: Record<string, unknown>;
      }>(`${base}/${link.documentId}`);
      if (metadata?.[SPEC_MARK] !== issue.identifier) continue;
      // itsaplan replaces `metadata` on update: keep any other keys the Doc carries.
      await t.client.patch(`${base}/${link.documentId}`, {
        version,
        ...doc,
        metadata: { ...metadata, ...mark },
      });
      return { title: doc.title, url: documentUrl(t, link.documentId) };
    }
  }
  const created = await t.client.post<{ id: number }>(base, doc);
  await t.client.post(`${base}/${created.id}/issues`, { issueId: issue.id });
  return { title: doc.title, url: documentUrl(t, created.id) };
}

/** The document's page, `/<team>/<KEY>/docs/<id>` on the web origin. */
function documentUrl(t: DocumentsTarget, id: number): string {
  const web = t.webBaseUrl.replace(/\/+$/, "");
  return `${web}/${encodeURIComponent(t.teamRef)}/${encodeURIComponent(t.projectKey)}/docs/${id}`;
}
