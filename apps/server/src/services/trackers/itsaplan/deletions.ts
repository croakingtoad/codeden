import type { TrackerIssue } from "@codeden/contracts";

/**
 * Deleted issues (CDEN-105). itsaplan has no deletion feed: a deleted issue just drops out of
 * every listing and its single read answers 404. The sync notices one two ways: an open issue
 * that has dropped off the board read (CDEN-160: its board signature reads `-`, so it counts as
 * moved) and whose read answers 404, and, at most every
 * `RECONCILE_INTERVAL_MS` (only when the board marker moved), the ids of a full listing
 * compared with the open issues the cursor watches and those the projection stores (CDEN-280; a
 * full listing of the project is checked the same way). Either way an issue counts as deleted only
 * after its own read answered 404: a 5xx, a timeout or a 429 fails the sync and removes nothing.
 */

/** How often, at most, the open issues are checked against a full listing. */
export const RECONCILE_INTERVAL_MS = 15 * 60 * 1000;

/** Whether the open issues are due a check against a full listing. */
export function reconcileDue(reconciledAt: string | undefined, now: number): boolean {
  if (!reconciledAt) return true;
  const at = Date.parse(reconciledAt);
  return Number.isNaN(at) || now - at >= RECONCILE_INTERVAL_MS;
}

/**
 * The stored issue of a deleted itsaplan issue, reported closed (`not_planned`, as an archived
 * one is) so the projection stops offering it as open work; null when it isn't stored or is
 * already closed. Everything else stays as stored: the tracker has nothing newer to say.
 */
export function closedAsDeleted(stored: TrackerIssue | undefined, at: string): TrackerIssue | null {
  if (stored?.state !== "open") return null;
  return { ...stored, state: "closed", closedAt: at, stateReason: "not_planned", updatedAt: at };
}

/**
 * Of the watched open issues, those a full listing (`all`) no longer returns and whose own read
 * (`read`) answers 404 (null). Any other answer throws, failing the sync: nothing is removed.
 */
export async function unlisted(
  watched: number[],
  all: Array<{ id: number }>,
  known: number[],
  read: (id: number) => Promise<unknown | null>,
): Promise<number[]> {
  const listed = new Set(all.map((raw) => raw.id));
  const missing = watched.filter((id) => !listed.has(id) && !known.includes(id));
  const reads = await Promise.all(missing.map((id) => read(id)));
  return missing.filter((_, i) => reads[i] === null);
}

/**
 * Stop watching the deleted issues (`revs`, `numbers`, by id) and return each stored one that
 * was open, reported closed. `stored` reads the projection's row by id, with its number when the
 * sync knows it (a cursor written before CDEN-105, read by a fresh process, has none: CDEN-279).
 */
export function dropDeleted(
  gone: number[],
  revs: Record<string, string>,
  numbers: Record<string, number>,
  at: string,
  stored: (id: number, number: number | undefined) => TrackerIssue | undefined,
): TrackerIssue[] {
  const closed: TrackerIssue[] = [];
  for (const id of gone) {
    const number = numbers[id];
    delete revs[id];
    delete numbers[id];
    const issue = closedAsDeleted(stored(id, number), at);
    if (issue) closed.push(issue);
  }
  // Only open issues are watched: a number stays only beside its marker.
  for (const id of Object.keys(numbers)) if (!(id in revs)) delete numbers[id];
  return closed;
}
