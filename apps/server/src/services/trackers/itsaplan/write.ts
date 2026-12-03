import { TrackerIssue, type TrackerIssueType, type TrackerStatus } from "@codeden/contracts";
import { errorMessage, ServiceError } from "../../errors";
import { withMarker } from "../github/issues";
import type {
  Commenter,
  CreateTrackerIssue,
  IssueAuthor,
  IssueLinks,
  LabelChange,
  LabelResult,
  SetStatusOptions,
  TrackerRef,
} from "../types";
import { TrackerChecklistOpenError } from "../types";
import type { ItsaplanClient } from "./client";
import {
  type ItsaplanIssue,
  type ItsaplanProjectCache,
  type ItsaplanProjectMap,
  type ItsaplanStateType,
  issueUrl,
  toTrackerIssue,
  typeFor,
} from "./map";

/** The writes, linkage and people reads of the itsaplan adapter (plan §5.2, FR-I4, FR-I5, FR-W2). */

/**
 * Moving an issue to completed was refused because it has open checklist items (FR-W2). The
 * caller leaves the issue started, comments and raises an inbox item; it never forces the move.
 */
export class ItsaplanChecklistOpenError extends TrackerChecklistOpenError {
  constructor(key: string, message: string) {
    super(key, message, "itsaplan_checklist_open");
    this.name = "ItsaplanChecklistOpenError";
  }
}

/**
 * `createIssue` created the issue, then failed to add its blocked_by links or its checklist, or
 * to map itsaplan's answer. Retrying the create would file a duplicate: the caller keeps `key`
 * and `externalId` and finishes or reports the step that failed (`cause` holds its error).
 */
export class ItsaplanPartialCreateError extends ServiceError {
  constructor(
    /** The created issue's key (`CDEN-60`) and itsaplan id. */
    readonly key: string,
    readonly externalId: string,
    readonly failedStep: "links" | "checklist" | "map",
    override readonly cause: unknown,
  ) {
    super(
      502,
      "itsaplan_partial_create",
      `Created ${key}, but its ${failedStep} step failed: ${errorMessage(cause)}`,
    );
    this.name = "ItsaplanPartialCreateError";
  }
}

/** itsaplan takes at most this many checklist items per batch request (else 422). */
export const CHECKLIST_BATCH = 100;

export interface ItsaplanWriterDeps {
  client: Pick<ItsaplanClient, "get" | "post" | "patch">;
  /** The project's columns, types, labels and members (`GET /projects/:key`). */
  project: ItsaplanProjectCache;
  /** The itsaplan project key, e.g. `CDEN`. */
  projectKey: string;
  /** The CodeDen project id the mapped issues carry. */
  projectId: string;
  /** itsaplan's web origin, for issue and comment URLs. */
  webBaseUrl: string;
  /** The project's `missingLabels` setting; `setLabels` takes it per call. */
  missingLabels: "create" | "skip";
  /** The itsaplan user CodeDen writes as: the author of the issues it creates. */
  identityUserId?: string;
  typeOverrides?: Record<string, TrackerIssueType>;
  log?: (message: string) => void;
}

/** The title of the checklist that holds an issue's acceptance criteria. */
export const CHECKLIST_TITLE = "Acceptance criteria";

const STATE_TYPE: Record<TrackerStatus, ItsaplanStateType> = {
  unstarted: "unstarted",
  started: "started",
  completed: "completed",
  canceled: "canceled",
};

interface FeedItem {
  id: number;
  kind: string;
  action: string | null;
  actorUserId: string | null;
}

interface FeedPage {
  items: FeedItem[];
  nextCursor: { ts: string; id: number } | null;
}

export class ItsaplanWriter {
  /** Labels already logged as skipped, so each is logged once. */
  private readonly skipLogged = new Set<string>();
  /** CodeDen types already logged as having no itsaplan type, so each is logged once. */
  private readonly typeLogged = new Set<TrackerIssueType>();

  constructor(private readonly deps: ItsaplanWriterDeps) {}

  /** Files the issue into the first backlog column (triage), else the first unstarted one. */
  async createIssue(issue: CreateTrackerIssue): Promise<TrackerIssue> {
    const project = await this.deps.project.get();
    const column =
      columnFor(project, "backlog") ??
      columnFor(project, "unstarted") ??
      fail(`itsaplan project ${this.deps.projectKey} has no backlog or unstarted column`);
    const labels = await this.labelIds(issue.labels, this.deps.missingLabels);
    const typeId = issue.type ? this.typeIdFor(project, issue.type) : null;
    // Read before the create, so an unknown key fails with nothing created.
    const blockers = [];
    for (const key of issue.blockedBy ?? []) blockers.push(await this.resolve(key));
    const created = await this.deps.client.post<ItsaplanIssue>(
      `/projects/${encodeURIComponent(this.deps.projectKey)}/issues`,
      {
        columnId: column,
        title: issue.title,
        ...(issue.body ? { description: issue.body } : {}),
        ...(typeId === null ? {} : { typeId }),
        ...(issue.parent ? { parentId: (await this.resolve(issue.parent)).id } : {}),
        ...(issue.phase ? { cycleId: Number(issue.phase) } : {}),
        ...(labels.ids.length ? { labelIds: labels.ids } : {}),
      },
    );
    // The issue exists from here on: a failure below must not read as "nothing was created".
    let step: ItsaplanPartialCreateError["failedStep"] = "links";
    try {
      for (const blocker of blockers) await this.addLink(created.id, blocker.id, "blocked_by");
      step = "checklist";
      if (issue.checklist?.length) await this.addChecklist(created.id, issue.checklist);
      step = "map";
      return TrackerIssue.parse(
        toTrackerIssue(created, await this.mapContext(), {
          creatorUserId: this.deps.identityUserId ?? null,
        }),
      );
    } catch (error) {
      throw new ItsaplanPartialCreateError(created.identifier, String(created.id), step, error);
    }
  }

  /**
   * Posted with the saved agent key, so the mapped agent is the author; CodeDen's marker goes on
   * as the second check of self-recognition (FR-ID3).
   */
  async comment(ref: TrackerRef, body: string): Promise<{ id: string; url: string }> {
    const issue = await this.resolve(ref.key);
    const posted = await this.deps.client.post<{ id: number }>(`/issues/${issue.id}/comments`, {
      body: withMarker(body),
    });
    return { id: String(posted.id), url: `${await this.urlOf(issue)}#comment-${posted.id}` };
  }

  async setLabels(
    ref: TrackerRef,
    change: LabelChange,
    opts: { missing: "create" | "skip" },
  ): Promise<LabelResult> {
    const issue = await this.resolve(ref.key);
    const add = await this.labelIds(change.add, opts.missing);
    const remove = new Set((await this.deps.project.get()).labelIds(change.remove).ids);
    const labelIds = [...new Set([...issue.labelIds, ...add.ids])].filter((id) => !remove.has(id));
    await this.deps.client.patch(`/issues/${issue.id}`, { labelIds });
    const skipped = new Set(add.skipped);
    return {
      added: change.add.filter((name) => !skipped.has(name)),
      removed: change.remove,
      skipped: add.skipped,
    };
  }

  /**
   * Moves the issue to the first column of the status's stateType; never picks by name. False
   * when it is already in a column of that stateType, or `onlyFrom` leaves it where it is.
   */
  async setStatus(
    ref: TrackerRef,
    status: TrackerStatus,
    opts: SetStatusOptions = {},
  ): Promise<boolean> {
    const project = await this.deps.project.get();
    const issue = await this.resolve(ref.key);
    const stateType = STATE_TYPE[status];
    const current = project.columns.get(issue.columnId)?.stateType;
    if (current === stateType) return false;
    if (opts.onlyFrom && !(current && opts.onlyFrom.includes(current))) return false;
    const columnId =
      columnFor(project, stateType) ??
      fail(`itsaplan project ${this.deps.projectKey} has no ${stateType} column`);
    try {
      await this.deps.client.patch(`/issues/${issue.id}`, { columnId });
    } catch (error) {
      if (error instanceof ServiceError && error.code === "itsaplan_checklist_open") {
        throw new ItsaplanChecklistOpenError(ref.key, error.message);
      }
      throw error;
    }
    return true;
  }

  /** `blocks` and `relates` links to each ref, and `duplicates` to one; existing links are kept. */
  async link(ref: TrackerRef, links: IssueLinks): Promise<void> {
    const issue = await this.resolve(ref.key);
    const wanted: Array<[TrackerRef, "blocks" | "relates" | "duplicates"]> = [
      ...(links.blocks ?? []).map((r) => [r, "blocks"] as [TrackerRef, "blocks"]),
      ...(links.relates ?? []).map((r) => [r, "relates"] as [TrackerRef, "relates"]),
      ...(links.duplicates ? [[links.duplicates, "duplicates"] as [TrackerRef, "duplicates"]] : []),
    ];
    for (const [target, kind] of wanted) {
      await this.addLink(issue.id, (await this.resolve(target.key)).id, kind);
    }
  }

  /** The creator: itsaplan issues have no creator field, so it is the `created` entry's actor. */
  async issueAuthor(ref: TrackerRef): Promise<IssueAuthor> {
    const issue = await this.resolve(ref.key);
    const page = await this.deps.client.get<FeedPage>(`/issues/${issue.id}/feed`, {
      filter: "history",
      order: "asc",
      limit: 10,
    });
    const created = page.items.find((item) => item.action === "created");
    return this.person(created?.actorUserId ?? null);
  }

  /** One entry per comment (replies included), oldest first. */
  async commenters(ref: TrackerRef): Promise<Commenter[]> {
    const issue = await this.resolve(ref.key);
    const people: Commenter[] = [];
    let cursor: string | undefined;
    do {
      const page = await this.deps.client.get<FeedPage>(`/issues/${issue.id}/feed`, {
        filter: "comments",
        order: "asc",
        limit: 100,
        cursor,
      });
      for (const item of page.items) {
        if (item.kind === "comment") people.push(await this.person(item.actorUserId));
      }
      cursor = page.nextCursor ? JSON.stringify(page.nextCursor) : undefined;
    } while (cursor);
    return people;
  }

  // internals

  /** The issue behind a key such as `CDEN-12`. */
  private resolve(key: string): Promise<ItsaplanIssue> {
    const match = /^(.+)-(\d+)$/.exec(key);
    if (!match) throw new ServiceError(422, "itsaplan_validation", `Not an itsaplan key: ${key}`);
    return this.deps.client.get<ItsaplanIssue>(
      `/projects/${encodeURIComponent(match[1] ?? "")}/issues/${match[2]}`,
    );
  }

  private async addLink(issueId: number, targetIssueId: number, kind: string): Promise<void> {
    try {
      await this.deps.client.post(`/issues/${issueId}/links`, { targetIssueId, kind });
    } catch (error) {
      // 409: "These issues are already linked", which is what was asked for.
      if (!(error instanceof ServiceError && error.code === "itsaplan_conflict")) throw error;
    }
  }

  /**
   * Label ids for names. Names the project lacks are created (`create`; the project is read
   * again after) or skipped and logged once per label (`skip`).
   */
  private async labelIds(
    names: string[],
    missing: "create" | "skip",
  ): Promise<{ ids: number[]; skipped: string[] }> {
    let found = (await this.deps.project.get()).labelIds(names);
    if (found.missing.length === 0) return { ids: found.ids, skipped: [] };
    if (missing === "skip") {
      for (const name of found.missing) {
        if (this.skipLogged.has(name)) continue;
        this.skipLogged.add(name);
        this.deps.log?.(
          `itsaplan project ${this.deps.projectKey} has no label "${name}"; skipping it (missingLabels: skip)`,
        );
      }
      return { ids: found.ids, skipped: found.missing };
    }
    for (const name of found.missing) {
      try {
        await this.deps.client.post(
          `/projects/${encodeURIComponent(this.deps.projectKey)}/labels`,
          { name },
        );
      } catch (error) {
        // 409: someone created it meanwhile; the fresh read below picks it up.
        if (!(error instanceof ServiceError && error.code === "itsaplan_conflict")) throw error;
      }
    }
    this.deps.project.invalidate();
    found = (await this.deps.project.get()).labelIds(names);
    return { ids: found.ids, skipped: [] };
  }

  /** The checklist of acceptance criteria, its items sent in batches itsaplan accepts. */
  private async addChecklist(issueId: number, items: string[]): Promise<void> {
    const list = await this.deps.client.post<{ id: number }>(`/issues/${issueId}/checklists`, {
      title: CHECKLIST_TITLE,
    });
    for (let i = 0; i < items.length; i += CHECKLIST_BATCH) {
      await this.deps.client.post(`/checklists/${list.id}/items/batch`, {
        items: items.slice(i, i + CHECKLIST_BATCH).map((content) => ({ content })),
      });
    }
  }

  /** The project's issue type for a CodeDen type; null (logged once per type) when it has none. */
  private typeIdFor(project: ItsaplanProjectMap, type: TrackerIssueType): number | null {
    const match = project.raw.issueTypes.find(
      (t) => typeFor(t.name, this.deps.typeOverrides) === type,
    );
    if (!match && !this.typeLogged.has(type)) {
      this.typeLogged.add(type);
      this.deps.log?.(
        `itsaplan project ${this.deps.projectKey} has no issue type for "${type}"; creating issues without a type`,
      );
    }
    return match?.id ?? null;
  }

  /** Project members have write access (`member`); anyone else is `none`. */
  private async person(userId: string | null): Promise<IssueAuthor> {
    const login = userId ? ((await this.deps.project.get()).usernames.get(userId) ?? null) : null;
    return { login, association: login ? "member" : "none" };
  }

  private async urlOf(issue: ItsaplanIssue): Promise<string> {
    const project = await this.deps.project.get();
    return issueUrl(this.deps.webBaseUrl, project.raw.project.teamRef, issue.identifier);
  }

  private async mapContext() {
    return {
      projectId: this.deps.projectId,
      project: await this.deps.project.get(),
      webBaseUrl: this.deps.webBaseUrl,
      typeOverrides: this.deps.typeOverrides,
    };
  }
}

/** The PR-body line that closes an itsaplan issue. */
export function closingKeywordFor(ref: TrackerRef): string {
  return `Fixes ${ref.key}`;
}

/** How a PR body or commit message names an issue: closes it, or only refers to it. */
export type IssueRefKind = "closes" | "refs" | "partOf";

export interface IssueRefMention {
  key: string;
  kind: IssueRefKind;
}

// The closing verbs and their case rules are GitHub's (`closingIssueNumbers`).
const ISSUE_REF =
  /\b(?:(close[sd]?|fix(?:e[sd])?|resolve[sd]?)|(refs?)|(part\s+of))\s*:?\s+([a-z][a-z0-9]*-\d+)\b/gi;

/**
 * Every issue key a PR body or commit message names with Fixes/Closes/Resolves (`closes`), Refs
 * (`refs`) or Part of (`partOf`), in order of first mention, one entry per key and kind. With
 * `projectKey`, keys of other projects are left out.
 */
export function parseIssueRefs(text: string, projectKey?: string): IssueRefMention[] {
  const prefix = projectKey ? `${projectKey.toUpperCase()}-` : null;
  const seen = new Set<string>();
  const out: IssueRefMention[] = [];
  for (const m of text.matchAll(ISSUE_REF)) {
    const key = (m[4] ?? "").toUpperCase();
    if (prefix && !key.startsWith(prefix)) continue;
    const kind: IssueRefKind = m[1] ? "closes" : m[2] ? "refs" : "partOf";
    if (seen.has(`${kind} ${key}`)) continue;
    seen.add(`${kind} ${key}`);
    out.push({ key, kind });
  }
  return out;
}

/**
 * Keys of the issues a PR body or commit message closes: Fixes/Closes/Resolves only. Refs and
 * Part of name an issue without closing it (`parseIssueRefs` returns those).
 */
export function parseClosingRefs(text: string, projectKey?: string): string[] {
  return parseIssueRefs(text, projectKey)
    .filter((r) => r.kind === "closes")
    .map((r) => r.key);
}

/** The first column (in board order) of a stateType. */
function columnFor(project: ItsaplanProjectMap, stateType: ItsaplanStateType): number | null {
  return project.raw.columns.find((c) => c.stateType === stateType)?.id ?? null;
}

function fail(message: string): never {
  throw new ServiceError(422, "itsaplan_validation", message);
}
