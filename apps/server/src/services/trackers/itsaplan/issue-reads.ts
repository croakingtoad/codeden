import { createHash } from "node:crypto";
import { z } from "zod";
import { ServiceError } from "../../errors";
import type { ItsaplanClient } from "./client";
import { Limiter } from "./limiter";
import type { FeedPage, ItsaplanIssue } from "./map";
import type { Relist } from "./relist";

/** At most this many per-issue reads run at once, so a big first import isn't a burst. */
export const ISSUE_READ_CONCURRENCY = 4;
/** itsaplan answers at most 20 scopes per `GET /sync/rev`. */
export const REV_SCOPES_PER_READ = 20;

/**
 * The per-issue reads of `ItsaplanSync`: an issue's marker, its whole read, its comment count and
 * its creator. In a full listing (`relist`), each is read once for the version listed, and none
 * once the listing hit a 429.
 */
export class ItsaplanIssueReads {
  private readonly limiter = new Limiter(ISSUE_READ_CONCURRENCY);
  /** Issue id → creator user id; an issue's creator never changes. */
  private readonly creators = new Map<number, string | null>();

  constructor(private readonly client: Pick<ItsaplanClient, "get">) {}

  /**
   * Each active issue's links and checklists, by id, as a short signature, in one board read
   * (CDEN-160): they move the board marker but not the issue's `updatedAt` (itsaplan migrations
   * 0070 and 0210), and the board lists them for every issue. An
   * issue with neither reads "0", as an untouched marker did, which keeps the cursor small.
   */
  async boardSigs(key: string): Promise<Record<string, string>> {
    const path = `/projects/${encodeURIComponent(key)}/issues/board`;
    const res = BoardBody.safeParse(await this.client.get<unknown>(path));
    if (!res.success) {
      throw new ServiceError(502, "itsaplan_error", "itsaplan's board answer was not understood");
    }
    return Object.fromEntries(res.data.issues.map((raw) => [raw.id, boardSig(raw)]));
  }

  /**
   * The `issue:<id>` markers of these issues, by id, 20 a request: only to compare a cursor
   * written before CDEN-160, which holds markers, once more.
   */
  async revs(ids: number[]): Promise<Record<string, string>> {
    const revs: Record<string, string> = {};
    for (let i = 0; i < ids.length; i += REV_SCOPES_PER_READ) {
      const scopes = ids.slice(i, i + REV_SCOPES_PER_READ).map((id) => `issue:${id}`);
      const res = await this.client.get<{ revs: Record<string, string> }>("/sync/rev", {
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
  async detail(id: number, relist?: Relist, listedAt?: string): Promise<ItsaplanIssue | null> {
    const done = relist?.details.get(id);
    if (done && done.for === listedAt) return done.raw;
    let raw: ItsaplanIssue | null;
    try {
      raw = await this.get<ItsaplanIssue>(`/issues/${id}`, undefined, relist);
    } catch (err) {
      if (!(err instanceof ServiceError && err.status === 404)) throw err;
      raw = null;
    }
    if (relist && listedAt) relist.details.set(id, { for: listedAt, raw });
    return raw;
  }

  /** What the list rows lack: the real comment count and the creator (FR-I2). */
  async extras(
    raw: ItsaplanIssue,
    relist?: Relist,
  ): Promise<{ comments: number; creatorUserId: string | null }> {
    const [comments, creatorUserId] = await Promise.all([
      this.commentCount(raw, relist),
      this.creatorOf(raw.id, relist),
    ]);
    return { comments, creatorUserId };
  }

  /** Drop the creators of these issues (their project is no longer synced). */
  forget(issueIds: number[]): void {
    for (const id of issueIds) this.creators.delete(id);
  }

  /** A per-issue read, at most `ISSUE_READ_CONCURRENCY` at once; none once `relist` hit a 429. */
  private get<T>(
    path: string,
    query?: Parameters<ItsaplanClient["get"]>[1],
    relist?: Relist,
  ): Promise<T> {
    const get = () => this.client.get<T>(path, query);
    // The attempt the read was queued in, not the one current when it runs.
    const attempt = relist?.attempt;
    return this.limiter.run(() => (attempt ? attempt.read(get) : get()));
  }

  /** The issue's comment count; in a full listing, read once for the version read whole. */
  private async commentCount(raw: ItsaplanIssue, relist?: Relist): Promise<number> {
    const done = relist?.counts.get(raw.id);
    if (done && done.for === raw.updatedAt) return done.comments;
    const counts = await this.get<{ comments: number }>(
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
    const page = await this.get<FeedPage>(
      `/issues/${issueId}/feed`,
      { filter: "history", order: "asc", limit: 1 },
      relist,
    );
    const first = page.items[0];
    const creator = first?.action === "created" ? first.actorUserId : null;
    this.creators.set(issueId, creator);
    return creator;
  }
}

/**
 * The parts of a `GET /projects/:key/issues/board` row the signature reads. An itsaplan from
 * before 2026-11-30 (fa5af0f8) lists no checklists on the board: read as none, so its checklist
 * changes alone go unseen until the issue is otherwise read, but the sync still works.
 */
const BoardIssue = z.object({
  id: z.int(),
  links: z.array(z.object({ id: z.int(), relation: z.string(), issueId: z.int() })).default([]),
  checklists: z
    .array(
      z.object({
        id: z.int(),
        items: z.array(z.object({ id: z.int(), done: z.boolean() })).default([]),
      }),
    )
    .default([]),
});
type BoardIssue = z.infer<typeof BoardIssue>;
const BoardBody = z.object({ issues: z.array(BoardIssue) });

/**
 * Whether the issue is the link's stored source, the end whose marker a link change moved: itsaplan
 * stores `blocks`, `duplicates` and `relates` (from the smaller id), and the board shows the
 * target `blocked_by`, `duplicated_by`, or `relates` back. Only the source is read again, so an
 * unblocked issue stays unblocked `by` its blocker, as before.
 */
function isSource(raw: BoardIssue, link: BoardIssue["links"][number]): boolean {
  if (link.relation === "relates") return raw.id < link.issueId;
  return link.relation === "blocks" || link.relation === "duplicates";
}

function boardSig(raw: BoardIssue): string {
  const links = raw.links.filter((l) => isSource(raw, l));
  if (links.length === 0 && raw.checklists.length === 0) return "0";
  // itsaplan doesn't order the links: sort, so an unchanged issue keeps its signature.
  const parts = [
    ...links.map((l) => `l${l.id}:${l.relation}:${l.issueId}`),
    ...raw.checklists.flatMap((c) => [`c${c.id}`, ...c.items.map((i) => `i${i.id}:${+i.done}`)]),
  ].sort();
  return createHash("sha256").update(parts.join(",")).digest("base64url").slice(0, 16);
}
