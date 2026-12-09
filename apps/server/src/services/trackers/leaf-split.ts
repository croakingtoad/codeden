import type { BreakdownProposal, Project } from "@codeden/contracts";
import { errorMessage } from "../errors";
import type { BreakdownServices } from "./breakdown-apply";
import type { IssueTracker, TrackerLink, TrackerRef } from "./types";

/**
 * The tracker side of splitting a leaf (FR-F5, `factory/split.ts`). An applied breakdown of an
 * issue the factory was building, or that failed its size check, is a split: each child gets the
 * original's links (what it blocks, what blocks it, what it relates to), the original, now an
 * epic, moves to a started column, and the factory closes its item as split. A breakdown of an
 * epic no item works on changes nothing here. Links a child has already are not added again.
 */

/** A ref from a key alone: the tracker addresses issues by key; the number is its tail. */
function refOf(key: string): TrackerRef {
  return { key, number: Number(/(\d+)$/.exec(key)?.[1] ?? 0) };
}

/** The links a child inherits: all but `duplicates`, which says nothing of the children. */
const INHERITED: ReadonlySet<TrackerLink["kind"]> = new Set(["blocks", "blocked_by", "relates"]);

/** Give each child the original's links it doesn't have yet. */
async function inheritLinks(
  project: Project,
  tracker: IssueTracker,
  original: TrackerLink[],
  children: TrackerRef[],
): Promise<void> {
  const link = tracker.link?.bind(tracker);
  if (!link) return;
  const links = original.filter((l) => INHERITED.has(l.kind));
  if (links.length === 0) return;
  for (const child of children) {
    const has = (await tracker.getIssue(project, child)).links ?? [];
    const missing = links.filter(
      (l) => l.key !== child.key && !has.some((h) => h.kind === l.kind && h.key === l.key),
    );
    for (const l of missing) {
      const other = refOf(l.key);
      if (l.kind === "blocks") await link(project, child, { blocks: [other] });
      else if (l.kind === "blocked_by") await link(project, other, { blocks: [child] });
      else await link(project, child, { relates: [other] });
    }
  }
}

/**
 * After a breakdown was applied: when an item of the factory works on the issue, finish its split.
 * The item closes first (its children exist, so it must not be built any more); then the children
 * get the original's links and the original moves to started. A tracker error there doesn't undo
 * the applied breakdown: it is noted on the item, for a person to finish in the tracker.
 */
export async function finishLeafSplit(
  s: Pick<BreakdownServices, "factory" | "statusMoves">,
  project: Project,
  tracker: IssueTracker,
  proposal: Pick<BreakdownProposal, "issueKey" | "issueNumber">,
  childKeys: string[],
): Promise<void> {
  const item = s.factory.splittableItem(project.id, proposal.issueNumber);
  if (!item || childKeys.length === 0) return;
  await s.factory.closeAsSplit(project.id, item.id, childKeys);
  const ref = { number: proposal.issueNumber, key: proposal.issueKey };
  try {
    const original = await tracker.getIssue(project, ref);
    const byKey = new Map((original.children ?? []).map((c) => [c.key, c]));
    const children = childKeys.map((k) => byKey.get(k) ?? refOf(k));
    await inheritLinks(project, tracker, original.links ?? [], children);
    // An epic in progress: its work goes on in its children. A finished or canceled one stays put.
    // In the issue's status-move chain, like every other move of it (CDEN-154).
    if (tracker.capabilities.statusColumns) {
      await s.statusMoves.serialize(project.id, ref.number, () =>
        tracker.setStatus(project, ref, "started", { onlyFrom: ["backlog", "unstarted"] }),
      );
    }
  } catch (error) {
    s.factory.noteSplit(
      project.id,
      item.id,
      `Split, but the tracker failed while giving the children ${proposal.issueKey}'s links or moving it to started: ${errorMessage(error)}. Finish that in the tracker.`,
    );
  }
}
