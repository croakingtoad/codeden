import {
  type Project,
  TrackerComment,
  TrackerIssue,
  type TrackerIssueType,
} from "@codeden/contracts";
import { ServiceError } from "../../errors";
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

/**
 * Where the last sync left off. `updatedFrom` is inclusive, so the issues already taken at
 * `updatedAt` are remembered (`ids`) and skipped when the next listing returns them again.
 */
interface ItsaplanCursor {
  /** The `board:<projectId>` marker the listing was made under. */
  rev: string;
  updatedAt: string | null;
  ids: number[];
  /** The ids archived when the listing was made; absent in cursors written before CDEN-99. */
  archived?: number[];
}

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
}

export class ItsaplanSync {
  private readonly caches = new Map<string, ItsaplanProjectCache>();
  /** Issue id → creator user id; an issue's creator never changes. */
  private readonly creators = new Map<number, string | null>();
  /** `<project key>#<number>` → issue id, from the listings. */
  private readonly ids = new Map<string, number>();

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
    const prev = cursor ? (JSON.parse(cursor) as ItsaplanCursor) : null;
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

  /** The comments after the first `sinceCount`, oldest first. */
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
    return comments.slice(sinceCount).map((c) =>
      TrackerComment.parse({
        id: c.id,
        author: (c.actorUserId && map.usernames.get(c.actorUserId)) || c.actorName || null,
        body: c.body ?? "",
        createdAt: c.createdAt,
        url: `${url}#comment-${c.id}`,
      }),
    );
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
   * never sees them: the archive is compared with the ids the cursor remembers instead.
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
    return { changed, ids: [...now].sort((a, b) => a - b) };
  }

  /** An issue that left the archive: restored, or deleted (gone, so nothing to report). */
  private async restoredIssue(id: number): Promise<ItsaplanIssue | null> {
    try {
      return await this.deps.client.get<ItsaplanIssue>(`/issues/${id}`);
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
      this.deps.client.get<{ comments: number }>(`/issues/${raw.id}/feed/counts`),
      this.creatorOf(raw.id),
    ]);
    return { comments: counts.comments, creatorUserId };
  }

  /** The actor of the issue's first history entry, `created`. */
  private async creatorOf(issueId: number): Promise<string | null> {
    if (this.creators.has(issueId)) return this.creators.get(issueId) ?? null;
    const page = await this.deps.client.get<FeedPage>(`/issues/${issueId}/feed`, {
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

/** The itsaplan project key (`CDEN`) a CodeDen project tracks. */
function projectKeyOf(project: Project): string {
  if (project.tracker?.kind !== "itsaplan") {
    throw new ServiceError(409, "itsaplan_not_configured", `${project.name} doesn't use itsaplan`);
  }
  return project.tracker.projectKey;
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
