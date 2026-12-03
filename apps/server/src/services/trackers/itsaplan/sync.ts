import {
  type Project,
  TrackerComment,
  TrackerIssue,
  type TrackerIssueType,
} from "@codeden/contracts";
import { z } from "zod";
import { ServiceError } from "../../errors";
import { isCodedenComment, withoutMarker } from "../github/issues";
import type { TrackerCursor, TrackerRef, TrackerSyncResult } from "../types";
import type { ItsaplanClient } from "./client";
import {
  type ItsaplanIssue,
  ItsaplanProjectCache,
  type ItsaplanProjectMap,
  issueUrl,
  toTrackerIssue,
} from "./map";

/**
 * The read half of the itsaplan adapter (FR-I3, plan §5.4), for `TrackerSync`: `sync` and
 * `newComments`. Steady state costs one `GET /sync/rev` per tick (NFR-2); only when the board
 * marker moved does it list the issues updated since the cursor.
 */

/** itsaplan's list limit is 1-500; the largest page keeps a burst to few calls. */
export const PAGE_SIZE = 500;
const COMMENT_PAGE_SIZE = 100;
/** At most this many per-issue reads run at once, so a big first import isn't a burst. */
export const ISSUE_READ_CONCURRENCY = 4;

/**
 * Where the last sync left off. `updatedFrom` is inclusive, so the issues already taken at
 * `updatedAt` are remembered (`ids`) and skipped when the next listing returns them again.
 */
const ItsaplanCursor = z.object({
  /** The `board:<projectId>` marker the listing was made under. */
  rev: z.string(),
  updatedAt: z.string().nullable(),
  ids: z.array(z.number().int()),
  /** The ids archived when the listing was made; absent in cursors written before CDEN-99. */
  archived: z.array(z.number().int()).optional(),
});
type ItsaplanCursor = z.infer<typeof ItsaplanCursor>;

/** One entry of `GET /issues/:id/feed`. */
interface FeedItem {
  id: number;
  kind: "comment" | "activity";
  action: string | null;
  actorUserId: string | null;
  actorName: string | null;
  body: string | null;
  createdAt: string;
}

interface FeedPage {
  items: FeedItem[];
  nextCursor: unknown;
}

export interface ItsaplanSyncDeps {
  client: Pick<ItsaplanClient, "get">;
  /** itsaplan's web origin, for issue and comment links. */
  webBaseUrl: string;
  /** Per-project issue type overrides (itsaplan type name → CodeDen type). */
  typeOverridesOf?: (project: Project) => Record<string, TrackerIssueType> | undefined;
  /** Server-side warnings (stderr by default). */
  warn?: (message: string) => void;
}

export class ItsaplanSync {
  private readonly caches = new Map<string, ItsaplanProjectCache>();
  /** Issue id → creator user id; an issue's creator never changes. */
  private readonly creators = new Map<number, string | null>();
  /** `<project key>#<number>` → issue id, from the listings. */
  private readonly ids = new Map<string, number>();
  private readonly issueReads = new Limiter(ISSUE_READ_CONCURRENCY);

  constructor(private readonly deps: ItsaplanSyncDeps) {}

  /** The project's cached columns, types, labels and users (`invalidate()` after a change). */
  projectCache(project: Project): ItsaplanProjectCache {
    const key = projectKeyOf(project);
    let cache = this.caches.get(key);
    if (!cache) {
      cache = new ItsaplanProjectCache(this.deps.client, key);
      this.caches.set(key, cache);
    }
    return cache;
  }

  async sync(project: Project, cursor: TrackerCursor): Promise<TrackerSyncResult> {
    const key = projectKeyOf(project);
    const cache = this.projectCache(project);
    let map = await cache.get();
    // Read the marker before listing: a change made during the listing moves it again.
    const rev = await this.boardRev(map.raw.project.id);
    const prev = this.readCursor(key, cursor);
    if (prev && prev.rev === rev) return { issues: [], cursor, changed: false };

    const since = await this.listSince(key, prev);
    const { updatedAt, ids } = since;
    const archive = await this.archiveChanges(key, prev?.archived, since.listed);
    const listed = [...since.listed, ...archive.changed];
    for (const raw of listed) this.ids.set(`${key}#${raw.sequenceNumber}`, raw.id);
    const extras = await Promise.all(listed.map((raw) => this.extrasOf(raw)));
    if (listed.some((raw, i) => !knows(map, raw, extras[i]?.creatorUserId))) {
      // A column, type, label or member added since the project was read.
      cache.invalidate();
      map = await cache.get();
    }
    const ctx = {
      projectId: project.id,
      project: map,
      webBaseUrl: this.deps.webBaseUrl,
      typeOverrides: this.deps.typeOverridesOf?.(project),
    };
    const issues = listed.map((raw, i) => TrackerIssue.parse(toTrackerIssue(raw, ctx, extras[i])));
    const next: ItsaplanCursor = { rev, updatedAt, ids, archived: archive.ids };
    return { issues, cursor: JSON.stringify(next), changed: true };
  }

  /**
   * The comments after the first `sinceCount`, oldest first. A comment is CodeDen's own
   * (`fromCodeden`) when its author's user id is the project's mapped agent, never by a name (a
   * non-member's display name can be anything), or when it carries CodeDen's marker; only the
   * user id makes it the work of CodeDen's account (`byCodedenAccount`). The author is a
   * member's username, never a display name, so a non-member can't pass as a member (or as
   * CodeDen) by name: a non-member's comment has no author.
   */
  async newComments(
    project: Project,
    ref: TrackerRef,
    sinceCount: number,
  ): Promise<TrackerComment[]> {
    const key = projectKeyOf(project);
    const id = this.ids.get(`${key}#${ref.number}`) ?? (await this.issueId(key, ref.number));
    const map = await this.projectCache(project).get();
    const comments = (await this.commentFeed(id)).filter((c) => c.kind === "comment");
    // A page lists top-level comments with their replies after them: order by time.
    comments.sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id - b.id);
    const url = issueUrl(this.deps.webBaseUrl, map.raw.project.teamRef, ref.key);
    const identity = project.tracker?.kind === "itsaplan" ? project.tracker.identity : null;
    return comments.slice(sinceCount).map((c) => {
      const body = c.body ?? "";
      const mine = identity !== null && c.actorUserId === identity.itsaplanUserId;
      const member = c.actorUserId ? map.usernames.get(c.actorUserId) : undefined;
      return TrackerComment.parse({
        id: c.id,
        author: member || (mine ? identity.username : null),
        body: withoutMarker(body),
        createdAt: c.createdAt,
        url: `${url}#comment-${c.id}`,
        fromCodeden: mine || isCodedenComment(body),
        byCodedenAccount: mine,
      });
    });
  }

  /** The stored cursor, or null (a full first sync) when there is none or it can't be read. */
  private readCursor(key: string, cursor: TrackerCursor): ItsaplanCursor | null {
    if (!cursor) return null;
    let value: unknown;
    try {
      value = JSON.parse(cursor);
    } catch {
      value = null;
    }
    const parsed = ItsaplanCursor.safeParse(value);
    if (parsed.success) return parsed.data;
    const warn = this.deps.warn ?? defaultWarn;
    warn(`itsaplan: ${key} sync cursor is unreadable, syncing everything again`);
    return null;
  }

  /** A per-issue read, at most `ISSUE_READ_CONCURRENCY` at once. */
  private issueGet<T>(path: string, query?: Parameters<ItsaplanClient["get"]>[1]): Promise<T> {
    return this.issueReads.run(() => this.deps.client.get<T>(path, query));
  }

  private async boardRev(projectId: number): Promise<string> {
    const scope = `board:${projectId}`;
    const res = await this.deps.client.get<{ revs: Record<string, string> }>("/sync/rev", {
      scopes: scope,
    });
    return res.revs[scope] ?? "0";
  }

  /**
   * Every issue updated since the cursor, oldest first. itsaplan has no page cursor: each page
   * starts at the last `updatedAt` seen, and the issues seen at that instant are skipped.
   */
  private async listSince(
    key: string,
    prev: ItsaplanCursor | null,
  ): Promise<{ listed: ItsaplanIssue[]; updatedAt: string | null; ids: number[] }> {
    const byId = new Map<number, ItsaplanIssue>();
    let at = prev?.updatedAt ?? null;
    let seenAt = new Set(prev?.ids ?? []);
    for (;;) {
      const from = at;
      const page = await this.deps.client.get<ItsaplanIssue[]>(
        `/projects/${encodeURIComponent(key)}/issues`,
        {
          sort: "updated",
          dir: "asc",
          limit: PAGE_SIZE,
          updatedFrom: from ?? undefined,
          includeArchived: true,
        },
      );
      for (const raw of page) {
        if (at !== null && raw.updatedAt < at) continue;
        if (raw.updatedAt === at && seenAt.has(raw.id)) continue;
        // An issue updated again while paging comes back later: keep its newest version.
        byId.delete(raw.id);
        byId.set(raw.id, raw);
        if (raw.updatedAt !== at) {
          at = raw.updatedAt;
          seenAt = new Set();
        }
        seenAt.add(raw.id);
      }
      if (page.length < PAGE_SIZE) break;
      if (page.at(-1)?.updatedAt === from) {
        throw new ServiceError(
          502,
          "itsaplan_error",
          `itsaplan: more than ${PAGE_SIZE} issues share the update time ${from}; sync can't page past them`,
        );
      }
    }
    return { listed: [...byId.values()], updatedAt: at, ids: [...seenAt] };
  }

  /**
   * The issues archived or restored since the cursor that the listing didn't return. itsaplan
   * moves the board marker on archive and restore but leaves `updatedAt` alone, so `updatedFrom`
   * never sees them: the archive is compared with the ids the cursor remembers instead. The ids
   * saved are the archive as reported: an issue archived or restored between the listing and
   * the archive read keeps its listed state, so the next sync sees the change.
   */
  private async archiveChanges(
    key: string,
    known: number[] | undefined,
    listed: ItsaplanIssue[],
  ): Promise<{ changed: ItsaplanIssue[]; ids: number[] }> {
    const archived = await this.deps.client.get<ItsaplanIssue[]>(
      `/projects/${encodeURIComponent(key)}/issues/archived`,
    );
    const was = new Set(known ?? []);
    const now = new Set(archived.map((raw) => raw.id));
    const seen = new Set(listed.map((raw) => raw.id));
    const changed = archived.filter((raw) => !was.has(raw.id) && !seen.has(raw.id));
    const restored = [...was].filter((id) => !now.has(id) && !seen.has(id));
    for (const raw of await Promise.all(restored.map((id) => this.restoredIssue(id)))) {
      if (raw) changed.push(raw);
    }
    const ids = new Set(now);
    for (const raw of [...listed, ...changed]) {
      if (raw.archivedAt) ids.add(raw.id);
      else ids.delete(raw.id);
    }
    return { changed, ids: [...ids].sort((a, b) => a - b) };
  }

  /** An issue that left the archive: restored, or deleted (gone, so nothing to report). */
  private async restoredIssue(id: number): Promise<ItsaplanIssue | null> {
    try {
      return await this.issueGet<ItsaplanIssue>(`/issues/${id}`);
    } catch (err) {
      if (err instanceof ServiceError && err.status === 404) return null;
      throw err;
    }
  }

  /** What the list rows lack: the real comment count and the creator (FR-I2). */
  private async extrasOf(
    raw: ItsaplanIssue,
  ): Promise<{ comments: number; creatorUserId: string | null }> {
    const [counts, creatorUserId] = await Promise.all([
      this.issueGet<{ comments: number }>(`/issues/${raw.id}/feed/counts`),
      this.creatorOf(raw.id),
    ]);
    return { comments: counts.comments, creatorUserId };
  }

  /** The actor of the issue's first history entry, `created`. */
  private async creatorOf(issueId: number): Promise<string | null> {
    if (this.creators.has(issueId)) return this.creators.get(issueId) ?? null;
    const page = await this.issueGet<FeedPage>(`/issues/${issueId}/feed`, {
      filter: "history",
      order: "asc",
      limit: 1,
    });
    const first = page.items[0];
    const creator = first?.action === "created" ? first.actorUserId : null;
    this.creators.set(issueId, creator);
    return creator;
  }

  private async issueId(key: string, number: number): Promise<number> {
    const issue = await this.deps.client.get<ItsaplanIssue>(
      `/projects/${encodeURIComponent(key)}/issues/${number}`,
    );
    this.ids.set(`${key}#${number}`, issue.id);
    return issue.id;
  }

  /** Every comment entry of an issue's activity feed, following `nextCursor`. */
  private async commentFeed(issueId: number): Promise<FeedItem[]> {
    const items: FeedItem[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await this.deps.client.get<FeedPage>(`/issues/${issueId}/feed`, {
        filter: "comments",
        order: "asc",
        limit: COMMENT_PAGE_SIZE,
        cursor,
      });
      items.push(...page.items);
      if (page.nextCursor == null) return items;
      cursor =
        typeof page.nextCursor === "string" ? page.nextCursor : JSON.stringify(page.nextCursor);
    }
  }
}

/**
 * How requests name the itsaplan project a CodeDen project tracks: its ref (`team.CDEN`) when
 * several teams use the key, else its key (`CDEN`).
 */
function projectKeyOf(project: Project): string {
  if (project.tracker?.kind !== "itsaplan") {
    throw new ServiceError(409, "itsaplan_not_configured", `${project.name} doesn't use itsaplan`);
  }
  return project.tracker.projectRef ?? project.tracker.projectKey;
}

/** Whether the cached project data knows every id the issue (and its creator) points at. */
function knows(map: ItsaplanProjectMap, raw: ItsaplanIssue, creator?: string | null): boolean {
  return (
    map.columns.has(raw.columnId) &&
    (raw.typeId === null || map.typeNames.has(raw.typeId)) &&
    raw.labelIds.every((id) => map.labelNames.has(id)) &&
    (!creator || map.usernames.has(creator))
  );
}

function defaultWarn(message: string): void {
  console.warn(`[codeden] ${new Date().toISOString()} ${message}`);
}

/** Runs at most `max` tasks at once; the rest wait their turn in order. */
class Limiter {
  private active = 0;
  private readonly waiting: Array<() => void> = [];

  constructor(private readonly max: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active < this.max) this.active++;
    else await new Promise<void>((resolve) => this.waiting.push(resolve));
    try {
      return await task();
    } finally {
      // Hand the slot straight to the next waiter, or free it.
      const next = this.waiting.shift();
      if (next) next();
      else this.active--;
    }
  }
}
