import type { TrackerIssue } from "@codeden/contracts";

/**
 * FR-L2: an issue with at least one child is an epic. Derived from the projected child count,
 * never stored, so an epic whose children are all removed is a leaf again. An Epic issue type is
 * informational only. GitHub issues carry no child count, so they are never epics (NFR-3).
 */
export function isEpic(issue: Pick<TrackerIssue, "childCount"> | null | undefined): boolean {
  return (issue?.childCount ?? 0) > 0;
}

/**
 * FR-L3: only leaves are built. The refusal for a start on an epic, worded for the PM to pass on
 * (the factory's Decompose step, factory/decompose.ts, hands such an epic to the PM's plan_epic),
 * or null for a leaf.
 */
export function epicRefusal(
  issue: Pick<TrackerIssue, "childCount" | "number" | "key">,
): string | null {
  if (!isEpic(issue)) return null;
  const n = issue.childCount ?? 0;
  const name = issue.key ?? `#${issue.number}`;
  return `${name} is an epic (${n} subtask${n === 1 ? "" : "s"}): only leaves are built. Build its subtasks instead, or break it down further if they don't cover the work.`;
}
