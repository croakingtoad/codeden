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

  /** The `issue:<id>` markers of these issues, by id, 20 a request, added to `revs` as read. */
  async revs(ids: number[], revs: Record<string, string> = {}): Promise<Record<string, string>> {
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
