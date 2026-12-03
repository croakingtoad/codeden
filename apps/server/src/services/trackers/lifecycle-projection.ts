import type { TrackerIssue, TrackerIssueLink } from "@codeden/contracts";
import { and, eq, isNotNull, or } from "drizzle-orm";
import { trackerIssues, trackerLinks } from "../../db/schema";
import type { Tx } from "../../events/projection-db";

/**
 * The lifecycle half of an issue event's projection (FR-L1), in the append transaction. An issue
 * event carries the links that touch the issue and its own counts; what it changes on the other
 * end (a partner's `blockedBy`, the parents' child counts) is recomputed here from the projected
 * rows, so a replay of the log gives the same tables. Issues without lifecycle fields (GitHub)
 * change nothing here.
 */
export function projectIssueLifecycle(
  tx: Tx,
  issue: TrackerIssue,
  prevParentKey: string | null,
): void {
  if (issue.issueLinks) replaceLinks(tx, issue.projectId, issue.key, issue.issueLinks);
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

/** Issue keys in a stable order (`CDEN-9` before `CDEN-10`). */
export function sortKeys(keys: string[]): string[] {
  return [...new Set(keys)].sort((a, b) => a.localeCompare(b, "en", { numeric: true }));
}
