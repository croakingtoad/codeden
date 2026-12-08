import { ItsaplanRateLimitError } from "./client";
import type { ItsaplanIssue } from "./map";

/**
 * A full listing of a project (the first sync, or a cursor that can't be resumed) in progress
 * (CDEN-262). It costs about three reads an issue, so on a big project a 429 can stop it halfway;
 * the next attempt goes on from here instead of from the first page: the listing from its last
 * page, the board's signatures, and each issue's whole read and comment count only when not read yet for the
 * version listed. Kept in memory: the result is still one import, and a restart starts over.
 */
export class Relist {
  /**
   * The board marker read by the first attempt, saved in the cursor: the reads kept from earlier
   * attempts are older than a later marker, so a change made between attempts shows next sync.
   */
  rev: string | null = null;
  /** The listing's position: the last `updatedAt` taken and the ids taken at it. */
  at: string | null = null;
  seenAt = new Set<number>();
  /** The rows listed so far, by id, in the order listed (an issue listed again moves last). */
  readonly rows = new Map<number, ItsaplanIssue>();
  /** The board's signatures (CDEN-160), read once by the first attempt, before any whole read. */
  sigs: Record<string, string> | null = null;
  /** Whole reads, by id, with the listed `updatedAt` each was read for (null: deleted). */
  readonly details = new Map<number, { for: string; raw: ItsaplanIssue | null }>();
  /** Comment counts, by id, with the `updatedAt` of the whole read each goes with. */
  readonly counts = new Map<number, { for: string; comments: number }>();
  /** The current attempt: each sync of the listing is one. */
  attempt = new RelistAttempt();

  /** A new attempt: reads may run again (those still queued from the last one stay refused). */
  resume(): this {
    this.attempt = new RelistAttempt();
    return this;
  }
}

/** One sync of a full listing: after its first 429 its reads still queued give up unsent. */
export class RelistAttempt {
  private limited: ItsaplanRateLimitError | null = null;

  /** Run a read, unless this attempt was already rate limited (NFR-6: no requests into a 429). */
  async read<T>(fn: () => Promise<T>): Promise<T> {
    if (this.limited) throw this.limited;
    try {
      return await fn();
    } catch (error) {
      if (error instanceof ItsaplanRateLimitError) this.limited = error;
      throw error;
    }
  }
}
