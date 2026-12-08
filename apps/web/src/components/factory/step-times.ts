import type { StepDurations, TimedStep, WorkType } from "@codeden/contracts";
import { shortDuration } from "@/components/factory-view/view-stats";
import { stepLabel } from "./meta";

/**
 * Time per step as the factory panel and the item page show it (§10.1): each step's name in its
 * pipeline, what it covers, and its durations.
 */

/** A step's name in a pipeline, as the pipeline diagram names it. */
export function timeStepLabel(step: TimedStep, type: WorkType | null): string {
  switch (step) {
    case "revise":
      return "Revise rounds";
    case "checks":
      return "Waiting for CI and checks";
    // The diagram calls the docs pipeline's review node "Checks": that is `checks` here.
    case "review":
      return type === "docs" ? "Review" : stepLabel("review", type);
    default:
      return stepLabel(step, type);
  }
}

/** What each step's time covers (the row's hover). */
export const TIME_STEP_HELP: Record<TimedStep, string> = {
  queued: "Waiting in the queue for a free agent.",
  reproduce: "An agent reproduces the bug with a failing test or probe.",
  analyze:
    "An agent checks the feature and writes its spec. With spec approval on, the time the spec waits for you counts here too.",
  implement: "The builder makes the change and opens a pull request.",
  review:
    "The pull request waits for the independent reviewer's verdict, or its re-check of new commits. Docs-only changes, and any change when the review is turned off, skip it.",
  revise:
    "Back with the builder after a failed review or merge check, waiting for a free agent included, until the fix is back for review.",
  checks: "The review passed or was skipped; the other merge checks, mostly CI, are still running.",
  merge:
    "Every check passed: in the merge queue or waiting for you to merge, escalated work included, then watching CI on the default branch after an automatic merge.",
};

/** "45m", "5h 20m", "2.5d"; "<1m" under a minute, "0m" for none, "—" without items. */
export function stepDuration(ms: number | null): string {
  if (ms === null) return "—";
  if (ms === 0) return "0m";
  if (ms < 60_000) return "<1m";
  return shortDuration(ms);
}

/** "Total 5h · average 1h 15m · median 50m". */
export function durationsTitle(kind: string, d: StepDurations): string {
  return `${kind}: total ${stepDuration(d.totalMs)} · average ${stepDuration(d.averageMs)} · median ${stepDuration(d.medianMs)}`;
}

/** Share of `max` in percent for a bar (0 when there is nothing to compare with). */
export function barPercent(value: number, max: number): number {
  return max > 0 ? Math.min(100, (value / max) * 100) : 0;
}
