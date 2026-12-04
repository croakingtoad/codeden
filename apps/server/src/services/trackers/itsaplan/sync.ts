import {
  type Project,
  TrackerComment,
  TrackerIssue,
  type TrackerIssueType,
  type TrackerPhase,
} from "@codeden/contracts";
import { z } from "zod";
import { ServiceError } from "../../errors";
import { isCodedenComment, withoutMarker } from "../github/issues";
import type { TrackerCursor, TrackerRef, TrackerSyncResult } from "../types";
import type { ItsaplanClient } from "./client";
import { ItsaplanCycles } from "./lifecycle";
import { Limiter } from "./limiter";
import {
  type FeedItem,
  type FeedPage,
  type ItsaplanIssue,
  ItsaplanProjectCache,
  isOpen,
  issueUrl,
  knows,
  toTrackerIssue,
} from "./map";
import { Relist } from "./relist";

/**
 * The read half of the itsaplan adapter (FR-I3, plan §5.4), for `TrackerSync`: `sync` and
 * `newComments`. Steady state costs one `GET /sync/rev` per tick (NFR-2); only when the board
 * marker moved does it list the issues updated since the cursor, and read the `issue:<id>`
 * markers of the open issues (20 a request): a link or checklist change moves those but not the
 * issue's `updatedAt`. Every changed issue is read whole (`GET /issues/:id`) for its lifecycle
 * fields (FR-L1).
 */

/** itsaplan's list limit is 1-500; the largest page keeps a burst to few calls. */
export const PAGE_SIZE = 500;
const COMMENT_PAGE_SIZE = 100;
/** At most this many per-issue reads run at once, so a big first import isn't a burst. */
export const ISSUE_READ_CONCURRENCY = 4;
/** itsaplan answers at most 20 scopes per `GET /sync/rev`. */
export const REV_SCOPES_PER_READ = 20;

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
  /**
   * The `issue:<id>` marker of each open issue, by id, when last read; absent in cursors written
   * before CDEN-39 (those issues are read again as they change).
   */
  issueRevs: z.record(z.string(), z.string()).optional(),
  /**
   * Set once a listing has given every stored issue its column's stateType. Absent in cursors
   * written before CDEN-241: their issues were stored without one, so the next sync lists them all
   * again and `TrackerSync` fills it in silently.
   */
  stateTypes: z.literal(true).optional(),
});
type ItsaplanCursor = z.infer<typeof ItsaplanCursor>;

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
  private readonly cycles = new Map<string, ItsaplanCycles>();
  /** Issue id → creator user id; an issue's creator never changes. */
  private readonly creators = new Map<number, string | null>();
  /** `<project key>#<number>` → issue id, from the listings. */
  private readonly ids = new Map<string, number>();
  private readonly issueReads = new Limiter(ISSUE_READ_CONCURRENCY);
  /** By project key: the full listing a rate limit stopped, resumed by the next sync (CDEN-262). */
  private readonly relists = new Map<string, Relist>();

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

  /** The project's cycles, as phases (read now: the slower tick). */
  phases(project: Project): Promise<TrackerPhase[]> {
    return this.cyclesOf(project).list();
  }

  cyclesOf(project: Project): ItsaplanCycles {
    const key = projectKeyOf(project);
    let cycles = this.cycles.get(key);
    if (!cycles) {
      cycles = new ItsaplanCycles(this.deps.client, key);
      this.cycles.set(key, cycles);
    }
    return cycles;
  }

  async sync(project: Project, cursor: TrackerCursor): Promise<TrackerSyncResult> {
    const key = projectKeyOf(project);
    const cache = this.projectCache(project);
    let map = await cache.get();
    // Read the marker before listing: a change made during the listing moves it again.
    const rev = await this.boardRev(map.raw.project.id);
    const prev = this.readCursor(key, cursor);
    if (prev) this.relists.delete(key);
    if (prev && prev.rev === rev) return { issues: [], cursor, changed: false };
    // Without a cursor every issue is listed and read: resume the listing a 429 stopped.
    const relist = prev ? undefined : this.relistOf(key);
    if (relist) relist.rev ??= rev;

    // The open issues' markers are read before the listing, and every issue read whole after
    // its marker: a change made in between shows at the next sync.
    const known = prev?.issueRevs ?? {};
    const revs = relist?.revs ?? (await this.issueRevs(Object.keys(known).map(Number)));
    const since = await this.listSince(key, relist ?? positionOf(prev));
    const { updatedAt, ids } = since;
    const archive = await this.archiveChanges(key, prev?.archived, since.listed);
    const rows = [...since.listed, ...archive.changed];
    const seen = new Set(rows.map((raw) => raw.id));
    const fresh = rows.filter((raw) => isOpen(map, raw) && !(raw.id in revs)).map((r) => r.id);
    await this.issueRevs(fresh, revs);
    const moved = Object.keys(revs)
      .map(Number)
      .filter((id) => !seen.has(id) && known[id] !== undefined && known[id] !== revs[id]);
    const listed = (
      await Promise.all([
        ...rows.map((raw) => this.detailOf(raw.id, relist, raw.updatedAt).then((d) => d ?? raw)),
        ...moved.map((id) => this.detailOf(id)),
      ])
    ).filter((raw): raw is ItsaplanIssue => raw !== null);
    for (const raw of listed) this.ids.set(`${key}#${raw.sequenceNumber}`, raw.id);
    const extras = await Promise.all(listed.map((raw) => this.extrasOf(raw, relist)));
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
      phases: await this.cyclesOf(project).byId(listed.map((raw) => raw.cycle?.id ?? raw.cycleId)),
    };
    const issues = listed.map((raw, i) => TrackerIssue.parse(toTrackerIssue(raw, ctx, extras[i])));
    // Only open issues are watched for link and checklist changes.
    for (const raw of listed) if (!isOpen(map, raw)) delete revs[raw.id];
    for (const id of moved) if (!listed.some((raw) => raw.id === id)) delete revs[id];
    const next: ItsaplanCursor = {
      rev: relist?.rev ?? rev,
      updatedAt,
      ids,
      archived: archive.ids,
      issueRevs: revs,
      stateTypes: true,
    };
    if (relist) this.relists.delete(key);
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

  /** The project's full listing in progress, resumed, or a new one. */
  private relistOf(key: string): Relist {
    let relist = this.relists.get(key);
    if (!relist) {
      relist = new Relist();
      this.relists.set(key, relist);
    }
    return relist.resume();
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
    if (parsed.success) return parsed.data.stateTypes ? parsed.data : null;
    const warn = this.deps.warn ?? defaultWarn;
    warn(`itsaplan: ${key} sync cursor is unreadable, syncing everything again`);
    return null;
  }

  /** A per-issue read, at most `ISSUE_READ_CONCURRENCY` at once; none once `relist` hit a 429. */
  private issueGet<T>(
    path: string,
    query?: Parameters<ItsaplanClient["get"]>[1],
    relist?: Relist,
  ): Promise<T> {
    const get = () => this.deps.client.get<T>(path, query);
    // The attempt the read was queued in, not the one current when it runs.
    const attempt = relist?.attempt;
    return this.issueReads.run(() => (attempt ? attempt.read(get) : get()));
  }

  /** The `issue:<id>` markers of these issues, by id, 20 a request, added to `revs` as read. */
  private async issueRevs(
    ids: number[],
    revs: Record<string, string> = {},
  ): Promise<Record<string, string>> {
    for (let i = 0; i < ids.length; i += REV_SCOPES_PER_READ) {
      const scopes = ids.slice(i, i + REV_SCOPES_PER_READ).map((id) => `issue:${id}`);
      const res = await this.deps.client.get<{ revs: Record<string, string> }>("/sync/rev", {
        scopes: scopes.join(","),
      });
      for (const scope of scopes) revs[scope.slice("issue:".length)] = res.revs[scope] ?? "0";
    }
    return revs;
  }

  /**
   * The issue read whole (links, checklists, subtasks); null once it was deleted. In a full
   * listing, read once for the version listed (`listedAt`).
   */
  private async detailOf(
    id: number,
    relist?: Relist,
    listedAt?: string,
  ): Promise<ItsaplanIssue | null> {
    const done = relist?.details.get(id);
    if (done && done.for === listedAt) return done.raw;
    let raw: ItsaplanIssue | null;
    try {
      raw = await this.issueGet<ItsaplanIssue>(`/issues/${id}`, undefined, relist);
    } catch (err) {
      if (!(err instanceof ServiceError && err.status === 404)) throw err;
      raw = null;
    }
    if (relist && listedAt) relist.details.set(id, { for: listedAt, raw });
    return raw;
  }

  private async boardRev(projectId: number): Promise<string> {
    const scope = `board:${projectId}`;
    const res = await this.deps.client.get<{ revs: Record<string, string> }>("/sync/rev", {
      scopes: scope,
    });
    return res.revs[scope] ?? "0";
  }

  /**
   * Every issue updated since the position, oldest first. itsaplan has no page cursor: each page
   * starts at the last `updatedAt` seen, and the issues seen at that instant are skipped. The
   * position moves page by page, so a full listing a 429 stops goes on from its last page.
   */
  private async listSince(
    key: string,
    position: ListPosition,
  ): Promise<{ listed: ItsaplanIssue[]; updatedAt: string | null; ids: number[] }> {
    const byId = position.rows;
    for (;;) {
      const from = position.at;
      let at = from;
      let seenAt = position.seenAt;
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
      position.at = at;
      position.seenAt = seenAt;
      if (page.length < PAGE_SIZE) break;
      if (page.at(-1)?.updatedAt === from) {
        throw new ServiceError(
          502,
          "itsaplan_error",
          `itsaplan: more than ${PAGE_SIZE} issues share the update time ${from}; sync can't page past them`,
        );
      }
    }
    return { listed: [...byId.values()], updatedAt: position.at, ids: [...position.seenAt] };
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
    for (const raw of await Promise.all(restored.map((id) => this.detailOf(id)))) {
      if (raw) changed.push(raw);
    }
    const ids = new Set(now);
    for (const raw of [...listed, ...changed]) {
      if (raw.archivedAt) ids.add(raw.id);
      else ids.delete(raw.id);
    }
    return { changed, ids: [...ids].sort((a, b) => a - b) };
  }

  /** What the list rows lack: the real comment count and the creator (FR-I2). */
  private async extrasOf(
    raw: ItsaplanIssue,
    relist?: Relist,
  ): Promise<{ comments: number; creatorUserId: string | null }> {
    const [comments, creatorUserId] = await Promise.all([
      this.commentCount(raw, relist),
      this.creatorOf(raw.id, relist),
    ]);
    return { comments, creatorUserId };
  }

  /** The issue's comment count; in a full listing, read once for the version read whole. */
  private async commentCount(raw: ItsaplanIssue, relist?: Relist): Promise<number> {
    const done = relist?.counts.get(raw.id);
    if (done && done.for === raw.updatedAt) return done.comments;
    const counts = await this.issueGet<{ comments: number }>(
      `/issues/${raw.id}/feed/counts`,
      undefined,
      relist,
    );
    relist?.counts.set(raw.id, { for: raw.updatedAt, comments: counts.comments });
    return counts.comments;
  }

  /** The actor of the issue's first history entry, `created`. */
  private async creatorOf(issueId: number, relist?: Relist): Promise<string | null> {
    if (this.creators.has(issueId)) return this.creators.get(issueId) ?? null;
    const page = await this.issueGet<FeedPage>(
      `/issues/${issueId}/feed`,
      { filter: "history", order: "asc", limit: 1 },
      relist,
    );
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

/** Where a listing goes on from, and the rows it took so far (`Relist` keeps one between syncs). */
type ListPosition = Pick<Relist, "at" | "seenAt" | "rows">;

/** The position an incremental listing starts from: the cursor's. */
function positionOf(prev: ItsaplanCursor | null): ListPosition {
  return { at: prev?.updatedAt ?? null, seenAt: new Set(prev?.ids ?? []), rows: new Map() };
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

function defaultWarn(message: string): void {
  console.warn(`[codeden] ${new Date().toISOString()} ${message}`);
}
