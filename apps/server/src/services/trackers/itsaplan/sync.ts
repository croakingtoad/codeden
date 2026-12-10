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
import { dropDeleted, reconcileDue, unlisted } from "./deletions";
import { ItsaplanIssueReads } from "./issue-reads";
import { ItsaplanCycles } from "./lifecycle";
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
 * marker moved does it list the issues updated since the cursor, and read the board once for the
 * issues' links and checklists, closed ones too (CDEN-157): a change to those moves the board marker
 * but not the issue's `updatedAt` (CDEN-39), and one board read costs the same whatever the backlog
 * (CDEN-160). Every
 * changed issue is read whole (`GET /issues/:id`) for its lifecycle fields (FR-L1).
 */

/** itsaplan's list limit is 1-500; the largest page keeps a burst to few calls. */
export const PAGE_SIZE = 500;
const COMMENT_PAGE_SIZE = 100;

export { ISSUE_READ_CONCURRENCY, REV_SCOPES_PER_READ } from "./issue-reads";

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
   * Each open issue, by id, with the board's signature of its links and checklists when last
   * read; absent in cursors written before CDEN-39 (those issues are read again as they change).
   */
  issueRevs: z.record(z.string(), z.string()).optional(),
  /**
   * Set once `issueRevs` holds board signatures. Absent in cursors written before CDEN-160: they
   * hold `issue:<id>` markers, compared one last time with the markers read now.
   */
  issueRevsFrom: z.literal("board").optional(),
  /**
   * Each closed issue still on the board with links or checklists, by id, with its board signature
   * (CDEN-157); one absent reads "0". Absent in cursors written before: the board's is adopted.
   */
  closedRevs: z.record(z.string(), z.string()).optional(),
  /** The number of each watched open issue, by id, to report it once deleted (CDEN-105). */
  numbers: z.record(z.string(), z.number().int()).optional(),
  /** When the open issues were last checked against a full listing (CDEN-105). */
  reconciledAt: z.string().optional(),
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
  /** The issue as the projection stores it, to report it closed once deleted (CDEN-105). */
  storedIssue?: (projectId: string, number: number) => TrackerIssue | undefined;
  /** The same by itsaplan id (`externalId`), for a deleted issue whose number is unknown (CDEN-279). */
  storedIssueById?: (projectId: string, externalId: string) => TrackerIssue | undefined;
  /** The projection's open issues, checked for deletion with the watched ones (CDEN-280). */
  openIssues?: (projectId: string) => TrackerIssue[];
  /** The clock (ms), for the deleted-issue check's interval. */
  now?: () => number;
  /** The zone cycle dates start in (`UsageService.timezone`, CDEN-309); the system zone otherwise. */
  timeZone?: () => string;
}

export class ItsaplanSync {
  private readonly caches = new Map<string, ItsaplanProjectCache>();
  private readonly cycles = new Map<string, ItsaplanCycles>();
  /** `<project key>#<number>` → issue id, from the listings. */
  private readonly ids = new Map<string, number>();
  private readonly reads: ItsaplanIssueReads;
  /** By project key: the full listing a rate limit stopped, resumed by the next sync (CDEN-262). */
  private readonly relists = new Map<string, Relist>();

  constructor(private readonly deps: ItsaplanSyncDeps) {
    this.reads = new ItsaplanIssueReads(deps.client);
  }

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

  /** The project keys this sync keeps anything for. */
  keys(): string[] {
    const keys = [...this.caches.keys(), ...this.cycles.keys(), ...this.relists.keys()];
    for (const key of this.ids.keys()) keys.push(key.slice(0, key.lastIndexOf("#")));
    return [...new Set(keys)];
  }

  /** Drop all that is kept for a project key no project syncs any more (CDEN-270). */
  forget(key: string): void {
    this.caches.delete(key);
    this.cycles.delete(key);
    this.relists.delete(key);
    const gone: number[] = [];
    for (const [ref, id] of this.ids) {
      if (ref.slice(0, ref.lastIndexOf("#")) !== key) continue;
      this.ids.delete(ref);
      gone.push(id);
    }
    this.reads.forget(gone);
  }

  /** The project's cycles, as phases (read now: the slower tick). */
  phases(project: Project): Promise<TrackerPhase[]> {
    return this.cyclesOf(project).list();
  }

  cyclesOf(project: Project): ItsaplanCycles {
    const key = projectKeyOf(project);
    let cycles = this.cycles.get(key);
    if (!cycles) {
      cycles = new ItsaplanCycles(this.deps.client, key, this.deps.timeZone);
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

    // The board is read before the listing, and every issue read whole after it: a change made
    // in between shows at the next sync. An open issue gone from the board (deleted, archived)
    // reads "-": it moved, as its marker did.
    const known = prev?.issueRevs ?? {};
    if (relist) relist.sigs ??= await this.reads.boardSigs(key);
    const sigs = relist?.sigs ?? (await this.reads.boardSigs(key));
    const markers =
      prev && !prev.issueRevsFrom ? await this.reads.revs(Object.keys(known).map(Number)) : null;
    const revs: Record<string, string> = {};
    for (const id of Object.keys(known)) revs[id] = sigs[id] ?? "-";
    const since = await this.listSince(key, relist ?? positionOf(prev));
    const { updatedAt, ids } = since;
    const archive = await this.archiveChanges(key, prev?.archived, since.listed);
    const rows = [...since.listed, ...archive.changed];
    const seen = new Set(rows.map((raw) => raw.id));
    for (const raw of rows) if (isOpen(map, raw)) revs[raw.id] ??= sigs[raw.id] ?? "-";
    const moved = Object.keys(known)
      .map(Number)
      .filter((id) => !seen.has(id) && (markers ?? revs)[id] !== known[id]);
    // A closed issue's link or checklist change leaves its `updatedAt` alone too (CDEN-157).
    const closedKnown = prev?.closedRevs;
    if (closedKnown) {
      for (const [id, sig] of Object.entries(sigs)) {
        if (id in known || seen.has(Number(id))) continue;
        if (sig !== (closedKnown[id] ?? "0")) moved.push(Number(id));
      }
    }
    const listed = (
      await Promise.all([
        ...rows.map((raw) =>
          this.reads.detail(raw.id, relist, raw.updatedAt).then((d) => d ?? raw),
        ),
        ...moved.map((id) => this.reads.detail(id)),
      ])
    ).filter((raw): raw is ItsaplanIssue => raw !== null);
    for (const raw of listed) this.ids.set(`${key}#${raw.sequenceNumber}`, raw.id);
    const extras = await Promise.all(listed.map((raw) => this.reads.extras(raw, relist)));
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
    // Open issues are watched in `revs`, closed ones on the board in `closedRevs`.
    for (const raw of listed) if (!isOpen(map, raw)) delete revs[raw.id];
    // A moved open issue whose read answered 404 was deleted (CDEN-105).
    const gone = moved.filter((id) => !listed.some((raw) => raw.id === id));
    const now = this.deps.now?.() ?? Date.now();
    // A full listing (no cursor) is itself the check; otherwise one is listed when due. The
    // projection's open rows are checked too: one the cursor doesn't watch (deleted before
    // CDEN-105, or while the project was listed again) is never reported otherwise (CDEN-280).
    const reconcile = prev === null || reconcileDue(prev.reconciledAt, now);
    if (reconcile) {
      const all = prev ? await this.listSince(key, positionOf(null)) : since;
      const stored = (this.deps.openIssues?.(project.id) ?? []).map((i) => Number(i.externalId));
      const watched = [...new Set([...Object.keys(revs).map(Number), ...stored])].filter(
        (id) => id > 0 && !seen.has(id),
      );
      const read = (id: number) => this.reads.detail(id, relist);
      gone.push(...(await unlisted(watched, all.listed, gone, read)));
    }
    const numbers: Record<string, number> = {};
    for (const raw of listed) if (isOpen(map, raw)) numbers[raw.id] = raw.sequenceNumber;
    for (const id of Object.keys(revs)) {
      const number = numbers[id] ?? prev?.numbers?.[id] ?? this.numberOf(key, id);
      if (number !== undefined) numbers[id] = number;
    }
    const at = new Date(now).toISOString();
    const deleted = dropDeleted(gone, revs, numbers, at, (id, number) => {
      if (number === undefined) return this.deps.storedIssueById?.(project.id, String(id));
      this.ids.delete(`${key}#${number}`);
      return this.deps.storedIssue?.(project.id, number);
    });
    issues.push(...deleted);
    const closedRevs: Record<string, string> = {};
    for (const [id, sig] of Object.entries(sigs))
      if (sig !== "0" && !(id in revs)) closedRevs[id] = sig;
    const next: ItsaplanCursor = {
      rev: relist?.rev ?? rev,
      updatedAt,
      ids,
      archived: archive.ids,
      issueRevs: revs,
      issueRevsFrom: "board",
      closedRevs,
      numbers,
      reconciledAt: reconcile ? at : prev?.reconciledAt,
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
    for (const raw of await Promise.all(restored.map((id) => this.reads.detail(id)))) {
      if (raw) changed.push(raw);
    }
    const ids = new Set(now);
    for (const raw of [...listed, ...changed]) {
      if (raw.archivedAt) ids.add(raw.id);
      else ids.delete(raw.id);
    }
    return { changed, ids: [...ids].sort((a, b) => a - b) };
  }

  /** An issue's number from the listings this process saw, for cursors without `numbers`. */
  private numberOf(key: string, id: string): number | undefined {
    for (const [ref, known] of this.ids) {
      if (known === Number(id) && ref.startsWith(`${key}#`))
        return Number(ref.slice(key.length + 1));
    }
    return undefined;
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
