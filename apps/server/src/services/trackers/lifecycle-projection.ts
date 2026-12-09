import type { NewEvent, TrackerIssue, TrackerIssueLink } from "@codeden/contracts";
import { and, eq, isNotNull, ne, or } from "drizzle-orm";
import { trackerIssues, trackerLinks } from "../../db/schema";
import type { Tx } from "../../events/projection-db";
import { phaseMap, withPhase } from "../github/phases";
import { rowToIssue } from "../github/rows";

/**
 * The lifecycle half of an issue event's projection (FR-L1), in the append transaction. An issue
 * event carries the links that touch the issue and its own counts; what it changes on the other
 * end (a partner's `blockedBy`, the parents' child counts) is recomputed here from the projected
 * rows, so a replay of the log gives the same tables. An issue's initiative title is the latest:
 * it becomes every other row's with that initiative id (a rename in the tracker doesn't touch the
 * other issues, so they would keep the old title). Issues without lifecycle fields (GitHub)
 * change nothing here.
 */
export function projectIssueLifecycle(
  tx: Tx,
  issue: TrackerIssue,
  prevParentKey: string | null,
): void {
  if (issue.issueLinks) replaceLinks(tx, issue.projectId, issue.key, issue.issueLinks);
  if (issue.initiativeId && issue.initiative) {
    tx.update(trackerIssues)
      .set({ initiative: issue.initiative })
      .where(
        and(
          eq(trackerIssues.projectId, issue.projectId),
          eq(trackerIssues.initiativeId, issue.initiativeId),
          ne(trackerIssues.initiative, issue.initiative),
        ),
      )
      .run();
  }
  if (issue.childCount == null) return;
  for (const parent of new Set([prevParentKey, issue.parentKey ?? null])) {
    if (parent) recountChildren(tx, issue.projectId, parent);
  }
}

/** Every link that touches `key` becomes `links`; the issues on the other end get their `blockedBy` again. */
function replaceLinks(tx: Tx, projectId: string, key: string, links: TrackerIssueLink[]): void {
  const touches = and(
    eq(trackerLinks.projectId, projectId),
    or(eq(trackerLinks.fromKey, key), eq(trackerLinks.toKey, key)),
  );
  const before = tx.select().from(trackerLinks).where(touches).all();
  tx.delete(trackerLinks).where(touches).run();
  const rows = links.filter((l) => (l.from === key || l.to === key) && l.from !== l.to);
  if (rows.length > 0) {
    tx.insert(trackerLinks)
      .values(rows.map((l) => ({ projectId, fromKey: l.from, toKey: l.to, kind: l.kind })))
      .onConflictDoNothing()
      .run();
  }
  const partners = new Set<string>();
  for (const l of [
    ...before.map((r) => ({ from: r.fromKey, to: r.toKey, kind: r.kind })),
    ...rows,
  ]) {
    if (l.kind === "blocks" && l.from === key) partners.add(l.to);
  }
  for (const partner of partners) refreshBlockedBy(tx, projectId, partner);
}

function refreshBlockedBy(tx: Tx, projectId: string, key: string): void {
  const blockers = tx
    .select({ from: trackerLinks.fromKey })
    .from(trackerLinks)
    .where(
      and(
        eq(trackerLinks.projectId, projectId),
        eq(trackerLinks.toKey, key),
        eq(trackerLinks.kind, "blocks"),
      ),
    )
    .all()
    .map((r) => r.from);
  tx.update(trackerIssues)
    .set({ blockedBy: sortKeys(blockers) })
    .where(
      and(
        eq(trackerIssues.projectId, projectId),
        eq(trackerIssues.key, key),
        isNotNull(trackerIssues.blockedBy),
      ),
    )
    .run();
}

function recountChildren(tx: Tx, projectId: string, parentKey: string): void {
  const children = tx
    .select({ state: trackerIssues.state })
    .from(trackerIssues)
    .where(and(eq(trackerIssues.projectId, projectId), eq(trackerIssues.parentKey, parentKey)))
    .all();
  tx.update(trackerIssues)
    .set({
      childCount: children.length,
      openChildCount: children.filter((c) => c.state === "open").length,
    })
    .where(
      and(
        eq(trackerIssues.projectId, projectId),
        eq(trackerIssues.key, parentKey),
        isNotNull(trackerIssues.childCount),
      ),
    )
    .run();
}

/**
 * The lifecycle events (FR-L5) an issue event derives, as a before/after watch around its
 * projection: call it before projecting `issue`, and the returned function after, for the
 * `issue.status_changed`, `issue.unblocked` and `issue.children_completed` it caused. A link or
 * child change rewrites partner rows without an event of their own, so the issues it unblocks
 * and the parents it completes are found here, from the rows. Only projected rows are read, so a
 * replay of the log derives the same events (the store appends them; a replay doesn't). Issues
 * without status columns, links or subtasks (GitHub) derive nothing.
 */
export function watchLifecycle(tx: Tx, issue: TrackerIssue): () => NewEvent[] {
  if (issue.statusName == null && issue.childCount == null && issue.issueLinks == null) {
    return () => [];
  }
  const { projectId, key } = issue;
  const prev = row(tx, projectId, key);
  // Who this issue may unblock: itself and what it blocks, before and after.
  const blocked = new Set([key]);
  for (const l of tx
    .select({ to: trackerLinks.toKey })
    .from(trackerLinks)
    .where(
      and(
        eq(trackerLinks.projectId, projectId),
        eq(trackerLinks.fromKey, key),
        eq(trackerLinks.kind, "blocks"),
      ),
    )
    .all()) {
    blocked.add(l.to);
  }
  for (const l of issue.issueLinks ?? [])
    if (l.kind === "blocks" && l.from === key) blocked.add(l.to);
  const parents = new Set([key, prev?.parentKey, issue.parentKey].filter((k) => k != null));
  const openBlockersBefore = new Map(
    [...blocked].map((k) => [k, openBlockers(tx, projectId, k)] as const),
  );
  const openChildrenBefore = new Map(
    [...parents].map((k) => [k, row(tx, projectId, k)?.openChildCount ?? null] as const),
  );

  return () => {
    const out: NewEvent[] = [];
    const status = issue.statusName;
    if (prev?.statusName != null && status != null && prev.statusName !== status) {
      out.push({
        type: "issue.status_changed",
        sessionId: null,
        payload: {
          issue: { ...issue, sessionIds: [] },
          status,
          stateType: issue.stateType ?? null,
          previousStatus: prev.statusName,
        },
      });
    }
    for (const k of sortKeys([...blocked])) {
      const target = row(tx, projectId, k);
      if (target?.state !== "open") continue;
      if ((openBlockersBefore.get(k) ?? 0) > 0 && openBlockers(tx, projectId, k) === 0) {
        out.push({
          type: "issue.unblocked",
          sessionId: null,
          payload: { issue: current(tx, target), by: key },
        });
      }
    }
    for (const k of sortKeys([...parents])) {
      const parent = row(tx, projectId, k);
      if (!parent?.childCount) continue;
      if ((openChildrenBefore.get(k) ?? 0) > 0 && parent.openChildCount === 0) {
        out.push({
          type: "issue.children_completed",
          sessionId: null,
          payload: { issue: current(tx, parent), by: key },
        });
      }
    }
    return out;
  };
}

/** A partner's row as an issue, with its phase as `tracker_phases` lists it now (as `GithubStore` reads it). */
function current(tx: Tx, r: NonNullable<ReturnType<typeof row>>) {
  return withPhase(rowToIssue(r), phaseMap(tx, r.projectId, [r]));
}

function row(tx: Tx, projectId: string, key: string) {
  return tx
    .select()
    .from(trackerIssues)
    .where(and(eq(trackerIssues.projectId, projectId), eq(trackerIssues.key, key)))
    .get();
}

/** How many issues block `key` and are not closed (one not synced counts as open). */
function openBlockers(tx: Tx, projectId: string, key: string): number {
  const from = tx
    .select({ from: trackerLinks.fromKey })
    .from(trackerLinks)
    .where(
      and(
        eq(trackerLinks.projectId, projectId),
        eq(trackerLinks.toKey, key),
        eq(trackerLinks.kind, "blocks"),
      ),
    )
    .all();
  return from.filter((l) => row(tx, projectId, l.from)?.state !== "closed").length;
}

/**
 * One sync's events in the order to append them (CDEN-165): an issue's events before those of
 * the issues that block it, by the links stored and the links the events carry. `issue.unblocked`
 * reads the blocked issue's row when its blocker's event is projected, so a blocker and its
 * target that both close in one sync find the target closed and derive nothing, whatever order
 * the tracker listed them in. The rest keeps its order. A cycle of blocks links can't be put in
 * that order (the first-listed issue's events stay after its blockers'), so one of its issues
 * is still open when its blocker closes: `unblockedNotClosedLater` drops that `issue.unblocked`
 * when the sync appends the batch (CDEN-190). Without blocks links nothing moves.
 */
export function blockedFirst(
  events: NewEvent[],
  storedLinks: (projectId: string, key: string) => TrackerIssueLink[],
): NewEvent[] {
  const byKey = new Map<string, NewEvent[]>();
  for (const e of events) {
    const issue = issueOf(e);
    if (issue) byKey.set(issue.key, [...(byKey.get(issue.key) ?? []), e]);
  }
  const out: NewEvent[] = [];
  const seen = new Set<string>();
  const visit = (issue: TrackerIssue) => {
    if (seen.has(issue.key)) return;
    seen.add(issue.key);
    for (const l of [...storedLinks(issue.projectId, issue.key), ...(issue.issueLinks ?? [])]) {
      const target = l.kind === "blocks" && l.from === issue.key && byKey.get(l.to)?.[0];
      if (target) visit(issueOf(target) as TrackerIssue);
    }
    out.push(...(byKey.get(issue.key) ?? []));
  };
  for (const e of events) {
    const issue = issueOf(e);
    if (issue) visit(issue);
    else out.push(e);
  }
  return out;
}

/**
 * For `EventStore.append` of one sync's batch (CDEN-190): drop an `issue.unblocked` whose target
 * a later event of the batch closes (it leaves the issue closed). Only a cycle of blocks links
 * gets there, as `blockedFirst` puts every other target's events first; the rest is kept. A
 * replay of the log projects the same tables, but re-deriving a cycle's events one at a time
 * (without the batch) would find the dropped `issue.unblocked` again.
 */
export function unblockedNotClosedLater(
  batch: NewEvent[],
): (derived: NewEvent, sourceIndex: number) => boolean {
  const closedAt = new Map<string, number>();
  batch.forEach((e, i) => {
    const issue = issueOf(e);
    if (!issue) return;
    if (issue.state === "closed") closedAt.set(issue.key, i);
    else closedAt.delete(issue.key);
  });
  return (derived, sourceIndex) =>
    derived.type !== "issue.unblocked" ||
    (closedAt.get(issueOf(derived)?.key ?? "") ?? -1) <= sourceIndex;
}

function issueOf(e: NewEvent): TrackerIssue | undefined {
  return e.type.startsWith("issue.") ? (e.payload as { issue?: TrackerIssue }).issue : undefined;
}

/** Issue keys in a stable order (`CDEN-9` before `CDEN-10`). */
export function sortKeys(keys: string[]): string[] {
  return [...new Set(keys)].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}
