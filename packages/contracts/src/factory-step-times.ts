import { z } from "zod";
import { Id, Timestamp } from "./common";
import { type PipelineStepInput, pipelineStep, WorkType } from "./factory-pipeline";

/**
 * Time per step (§10.1, Visibility): where the factory's time goes, step by step, per pipeline,
 * so a user can see which steps are slow. Two times per step:
 * - **elapsed**: wall-clock time from the item entering the step to leaving it;
 * - **agent**: the time the item's agent sessions were in a turn during the step.
 *
 * Read on demand from each item's step history (written with every `factory.item.updated` event,
 * so it can be rebuilt from the log) and the sessions' turns; nothing else is stored.
 */

/**
 * The step an item's time is counted in: its pipeline step (`pipelineStep`), with revise rounds
 * told apart and the review step split in two:
 * - `intake`, `ignored`: before the factory takes the work on (not timed);
 * - `queued`: waiting for a free agent;
 * - `reproduce`, `analyze`: the first step of bugs and features (a spec waiting for a person's
 *   approval is still at `analyze`);
 * - `implement`: Create fix, Implement feature or Implement docs change;
 * - `review`: the pull request waits for the reviewer's verdict (or its re-check of new commits);
 * - `revise`: a revise round, from a failed review or merge check until the fix is back for
 *   review (waiting for a free agent included);
 * - `checks`: the review passed or was skipped, and the other merge checks (mostly CI) still run;
 * - `merge`: every check passed: in the merge queue, waiting for a person (also when escalated),
 *   or watching CI on the default branch after an automatic merge;
 * - `done`, `stopped`: finished (not timed).
 */
export const FactoryTimeStep = z.enum([
  "intake",
  "ignored",
  "queued",
  "reproduce",
  "analyze",
  "implement",
  "review",
  "revise",
  "checks",
  "merge",
  "done",
  "stopped",
]);
export type FactoryTimeStep = z.infer<typeof FactoryTimeStep>;

/** The steps the report times, in pipeline order. */
export const TIMED_STEPS = [
  "queued",
  "reproduce",
  "analyze",
  "implement",
  "review",
  "revise",
  "checks",
  "merge",
] as const satisfies readonly FactoryTimeStep[];

/** A step the report times. */
export const TimedStep = z.enum(TIMED_STEPS);
export type TimedStep = z.infer<typeof TimedStep>;

/** Whether time in the step is counted (not before intake, nor after the work finished). */
export function isTimedStep(step: FactoryTimeStep): step is TimedStep {
  return (TIMED_STEPS as readonly string[]).includes(step);
}

/** The timed steps of each pipeline, in order: bugs reproduce, features analyze, docs do neither. */
export const PIPELINE_TIMED_STEPS: Record<WorkType, readonly TimedStep[]> = {
  bug: ["queued", "reproduce", "implement", "review", "revise", "checks", "merge"],
  feature: ["queued", "analyze", "implement", "review", "revise", "checks", "merge"],
  docs: ["queued", "implement", "review", "revise", "checks", "merge"],
};

/** The fields of a work item that decide the step its time counts in. */
export interface TimeStepInput extends PipelineStepInput {
  checks: Array<{ name: string; state: string }>;
  /** Revise rounds so far: a build after the first one is a revise round. */
  attempts: number;
}

/** The step a work item's time counts in right now (see `FactoryTimeStep`). */
export function factoryTimeStep(item: TimeStepInput): FactoryTimeStep {
  const step = pipelineStep(item);
  if (step === "implement") return item.attempts > 0 ? "revise" : "implement";
  if (step !== "review") return step;
  // A failed check waits in verification for the builder's revise round to start.
  if (item.checks.some((c) => c.state === "fail")) return "revise";
  const review = item.checks.find((c) => c.name === "review");
  return review && review.state !== "pending" ? "checks" : "review";
}

/** The ranges the report is offered over. */
export const StepTimeRange = z.enum(["7d", "30d", "all"]);
export type StepTimeRange = z.infer<typeof StepTimeRange>;

/** Days in each range; null: all time. */
export const STEP_TIME_RANGE_DAYS: Record<StepTimeRange, number | null> = {
  "7d": 7,
  "30d": 30,
  all: null,
};

/** `GET /api/projects/:id/factory/step-times?range=7d|30d|all`: 30 days by default. */
export const FactoryStepTimesQuery = z.object({
  range: StepTimeRange.default("30d"),
});
export type FactoryStepTimesQuery = z.infer<typeof FactoryStepTimesQuery>;

/** One kind of time (elapsed or agent) in a step, over the items that spent time in it. */
export const StepDurations = z.object({
  /** Summed over the items, in milliseconds. */
  totalMs: z.number().nonnegative(),
  /** `totalMs` per item; null without items. */
  averageMs: z.number().nonnegative().nullable(),
  /** The median item's time; null without items. */
  medianMs: z.number().nonnegative().nullable(),
});
export type StepDurations = z.infer<typeof StepDurations>;

/** One step of a pipeline over the range. */
export const FactoryStepTime = z.object({
  step: TimedStep,
  /**
   * Items that spent time in the step during the range. An item that entered it more than once
   * (a review after each revise round) counts once, with all its time there.
   */
  items: z.int().nonnegative(),
  /** Of those, the ones in the step now: their time counts until now. */
  current: z.int().nonnegative(),
  /**
   * Wall-clock time in the step, within the range: a stay that began before the range counts
   * from its start, one still under way counts until now.
   */
  elapsed: StepDurations,
  /** Time the items' agent sessions were in a turn while in the step, within the range. */
  agent: StepDurations,
});
export type FactoryStepTime = z.infer<typeof FactoryStepTime>;

/** One pipeline's steps over the range. */
export const FactoryPipelineStepTimes = z.object({
  type: WorkType,
  /** Items of the pipeline that spent time in any of its steps during the range. */
  items: z.int().nonnegative(),
  /** Every timed step of the pipeline (`PIPELINE_TIMED_STEPS`), in order; unused ones are zero. */
  steps: z.array(FactoryStepTime),
});
export type FactoryPipelineStepTimes = z.infer<typeof FactoryPipelineStepTimes>;

/** `GET /api/projects/:id/factory/step-times`: time per step of each pipeline. */
export const FactoryStepTimes = z.object({
  projectId: Id,
  range: StepTimeRange,
  /** Start of the range; null for all time. */
  since: Timestamp.nullable(),
  /** End of the range: when the report was built. */
  until: Timestamp,
  /** Bug, feature and docs, in that order. */
  pipelines: z.array(FactoryPipelineStepTimes),
});
export type FactoryStepTimes = z.infer<typeof FactoryStepTimes>;

/** One step of one item, all time. */
export const FactoryItemStepTime = z.object({
  step: TimedStep,
  /** How many times the item entered the step. */
  visits: z.int().positive(),
  /** The item is in the step now: its time counts until now. */
  current: z.boolean(),
  elapsedMs: z.number().nonnegative(),
  agentMs: z.number().nonnegative(),
});
export type FactoryItemStepTime = z.infer<typeof FactoryItemStepTime>;

/** `GET /api/projects/:id/factory/items/:itemId/step-times`: where one item's time went. */
export const FactoryItemStepTimes = z.object({
  itemId: Id,
  /** Its pipeline; null before it was classified. */
  type: WorkType.nullable(),
  until: Timestamp,
  /** The timed steps it spent time in, in pipeline order. */
  steps: z.array(FactoryItemStepTime),
});
export type FactoryItemStepTimes = z.infer<typeof FactoryItemStepTimes>;
