import {
  type FactoryItemStepTime,
  type FactoryItemStepTimes,
  type FactoryPipelineStepTimes,
  type FactoryStepTimes,
  type FactoryTimeStep,
  isTimedStep,
  PIPELINE_TIMED_STEPS,
  STEP_TIME_RANGE_DAYS,
  type StepDurations,
  type StepTimeRange,
  TIMED_STEPS,
  type TimedStep,
  WorkType,
} from "@codeden/contracts";
import { median } from "./stats";

/**
 * Time per step (§10.1, Visibility), computed from the items' stays in their steps
 * (`factory_item_steps`, `step-spans.ts`) and their sessions' turns. Pure: `step-times-read.ts`
 * reads the inputs.
 */

const DAY_MS = 24 * 60 * 60 * 1000;

/** One stay of an item in a step, as `factory_item_steps` holds it. */
export interface StepSpan {
  itemId: string;
  type: WorkType | null;
  step: FactoryTimeStep;
  enteredAt: string;
  /** Null while the item is still in the step. */
  leftAt: string | null;
}

/** A stretch of time in milliseconds since the epoch. */
export interface Interval {
  start: number;
  end: number;
}

/** An item's time in one step: every stay summed. */
interface ItemStep {
  elapsedMs: number;
  agentMs: number;
  visits: number;
  current: boolean;
}

/** Start of the range before `now`; null for all time. */
export function rangeStart(range: StepTimeRange, now: Date): Date | null {
  const days = STEP_TIME_RANGE_DAYS[range];
  return days === null ? null : new Date(now.getTime() - days * DAY_MS);
}

function overlap(a: Interval, b: Interval): number {
  return Math.max(0, Math.min(a.end, b.end) - Math.max(a.start, b.start));
}

/**
 * One item's time per step within `window`, from its stays and its sessions' turns. A stay
 * counts when it touches the window, clipped to it (a stay still under way ends now, the window's
 * end). Agent time is the turns' time inside the clipped stay; turns of the item's sessions that
 * overlap (a builder and a reviewer at once) each count.
 */
function itemSteps(
  spans: readonly StepSpan[],
  turns: readonly Interval[],
  window: Interval,
): Map<TimedStep, ItemStep> {
  const out = new Map<TimedStep, ItemStep>();
  for (const span of spans) {
    if (!isTimedStep(span.step)) continue;
    const start = Date.parse(span.enteredAt);
    const end = span.leftAt === null ? window.end : Date.parse(span.leftAt);
    if (end < window.start || start > window.end) continue;
    const stay = { start: Math.max(start, window.start), end: Math.min(end, window.end) };
    const step = out.get(span.step) ?? { elapsedMs: 0, agentMs: 0, visits: 0, current: false };
    step.elapsedMs += Math.max(0, stay.end - stay.start);
    for (const turn of turns) step.agentMs += overlap(turn, stay);
    step.visits++;
    step.current ||= span.leftAt === null;
    out.set(span.step, step);
  }
  return out;
}

function durations(values: number[]): StepDurations {
  const totalMs = values.reduce((sum, v) => sum + v, 0);
  return {
    totalMs,
    averageMs: values.length > 0 ? totalMs / values.length : null,
    medianMs: median(values),
  };
}

/**
 * The project's time per step over `range` before `now`, per pipeline. `turnsOf` gives the turns
 * of an item's sessions. Stays of items without a pipeline (from before the factory had them)
 * don't count.
 */
export function stepTimes(
  projectId: string,
  spans: readonly StepSpan[],
  turnsOf: (itemId: string) => readonly Interval[],
  now: Date,
  range: StepTimeRange,
): FactoryStepTimes {
  const since = rangeStart(range, now);
  const window = { start: since?.getTime() ?? Number.NEGATIVE_INFINITY, end: now.getTime() };
  // An item's stays, per pipeline (a pipeline corrected while it waited keeps them apart).
  const byItem = new Map<string, { type: WorkType; spans: StepSpan[] }>();
  for (const span of spans) {
    if (span.type === null) continue;
    const key = `${span.type}:${span.itemId}`;
    const entry = byItem.get(key) ?? { type: span.type, spans: [] };
    entry.spans.push(span);
    byItem.set(key, entry);
  }
  const tallies = new Map<WorkType, { items: Set<string>; steps: Map<TimedStep, ItemStep[]> }>();
  for (const type of WorkType.options) tallies.set(type, { items: new Set(), steps: new Map() });
  for (const { type, spans: stays } of byItem.values()) {
    const itemId = stays[0]?.itemId as string;
    const tally = tallies.get(type);
    if (!tally) continue;
    for (const [step, time] of itemSteps(stays, turnsOf(itemId), window)) {
      tally.items.add(itemId);
      const list = tally.steps.get(step) ?? [];
      list.push(time);
      tally.steps.set(step, list);
    }
  }
  const pipelines: FactoryPipelineStepTimes[] = WorkType.options.map((type) => {
    const tally = tallies.get(type);
    return {
      type,
      items: tally?.items.size ?? 0,
      steps: PIPELINE_TIMED_STEPS[type].map((step) => {
        const times = tally?.steps.get(step) ?? [];
        return {
          step,
          items: times.length,
          current: times.filter((t) => t.current).length,
          elapsed: durations(times.map((t) => t.elapsedMs)),
          agent: durations(times.map((t) => t.agentMs)),
        };
      }),
    };
  });
  return {
    projectId,
    range,
    since: since?.toISOString() ?? null,
    until: now.toISOString(),
    pipelines,
  };
}

/** Where one item's time went, all time: each timed step it entered, in pipeline order. */
export function itemStepTimes(
  itemId: string,
  type: WorkType | null,
  spans: readonly StepSpan[],
  turns: readonly Interval[],
  now: Date,
): FactoryItemStepTimes {
  const window = { start: Number.NEGATIVE_INFINITY, end: now.getTime() };
  const times = itemSteps(spans, turns, window);
  const steps: FactoryItemStepTime[] = TIMED_STEPS.flatMap((step) => {
    const t = times.get(step);
    return t ? [{ step, ...t }] : [];
  });
  return { itemId, type, until: now.toISOString(), steps };
}
