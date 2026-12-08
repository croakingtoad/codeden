import {
  type FactoryItemStepTimes,
  type FactoryPipelineStepTimes,
  type FactoryStepTimes,
  PIPELINE_TIMED_STEPS,
  STEP_TIME_RANGE_DAYS,
  type StepTimeRange,
  type TimedStep,
  type WorkType,
} from "@codeden/contracts";

/**
 * The mock client's time per step (§10.1): a plausible month of factory work, where most time
 * goes to waiting for CI and for a person to merge. Empty outside a factory mode.
 */

const MIN = 60_000;

/** Items through each pipeline in 30 days. */
const ITEMS_30D: Record<WorkType, number> = { bug: 14, feature: 9, docs: 5 };

/**
 * Median minutes per item in each step: elapsed, and the agent's share of it. Revise rounds
 * reach only some items (`share`).
 */
const STEPS: Record<TimedStep, { elapsed: number; agent: number; share: number }> = {
  queued: { elapsed: 22, agent: 0, share: 1 },
  reproduce: { elapsed: 18, agent: 14, share: 1 },
  analyze: { elapsed: 26, agent: 19, share: 1 },
  implement: { elapsed: 48, agent: 41, share: 1 },
  review: { elapsed: 31, agent: 17, share: 1 },
  revise: { elapsed: 37, agent: 24, share: 0.35 },
  checks: { elapsed: 19, agent: 0, share: 1 },
  merge: { elapsed: 95, agent: 0, share: 1 },
};

/** Docs changes are quicker, and most skip the review. */
const DOCS_SCALE: Partial<Record<TimedStep, number>> = { implement: 0.3, review: 0.2 };

function figures(n: number, medianMin: number) {
  if (n === 0) return { totalMs: 0, averageMs: null, medianMs: null };
  const median = medianMin * MIN;
  const average = median * 1.3;
  return { totalMs: Math.round(average * n), averageMs: average, medianMs: median };
}

function pipeline(type: WorkType, days: number): FactoryPipelineStepTimes {
  const items = Math.max(1, Math.round((ITEMS_30D[type] * days) / 30));
  return {
    type,
    items,
    steps: PIPELINE_TIMED_STEPS[type].map((step) => {
      const s = STEPS[step];
      const scale = type === "docs" ? (DOCS_SCALE[step] ?? 1) : 1;
      const n =
        type === "docs" && step === "review" ? Math.round(items / 3) : Math.round(items * s.share);
      return {
        step,
        items: n,
        current: step === "checks" || step === "review" ? Math.min(n, 1) : 0,
        elapsed: figures(n, s.elapsed * scale),
        agent: figures(n, s.agent * scale),
      };
    }),
  };
}

/** The demo report; empty outside a factory mode. */
export function demoStepTimes(
  projectId: string,
  range: StepTimeRange,
  factory: boolean,
): FactoryStepTimes {
  const now = new Date();
  const days = STEP_TIME_RANGE_DAYS[range];
  const types: WorkType[] = ["bug", "feature", "docs"];
  return {
    projectId,
    range,
    since: days === null ? null : new Date(now.getTime() - days * 86_400_000).toISOString(),
    until: now.toISOString(),
    pipelines: types.map((type) =>
      factory
        ? pipeline(type, days ?? 120)
        : {
            type,
            items: 0,
            steps: PIPELINE_TIMED_STEPS[type].map((step) => ({
              step,
              items: 0,
              current: 0,
              elapsed: figures(0, 0),
              agent: figures(0, 0),
            })),
          },
    ),
  };
}

/** One demo item's breakdown: the steps of its pipeline up to the one it is in. */
export function demoItemStepTimes(
  itemId: string,
  type: WorkType | null,
  done: boolean,
): FactoryItemStepTimes {
  const steps = PIPELINE_TIMED_STEPS[type ?? "feature"].filter((s) => s !== "revise");
  const upTo = done ? steps.length : Math.max(1, Math.ceil(steps.length / 2));
  return {
    itemId,
    type,
    until: new Date().toISOString(),
    steps: steps.slice(0, upTo).map((step, n) => ({
      step,
      visits: 1,
      current: !done && n === upTo - 1,
      elapsedMs: STEPS[step].elapsed * MIN,
      agentMs: STEPS[step].agent * MIN,
    })),
  };
}
