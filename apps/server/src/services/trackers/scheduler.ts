import type {
  LeafEligibility,
  LeafIneligibleReason,
  TrackerIssue,
  TrackerPhase,
} from "@codeden/contracts";
import type { TrackerCapabilities } from "./types";

/**
 * The shared lifecycle scheduler's rules (FR-L12): eligibility (FR-F2 a-d), ordering (FR-F3) and
 * which phases are open for work (FR-L4, FR-F6). Pure: the PM tools, the phase-close watcher
 * (`LifecycleScheduler`) and, from PR E, the factory loop call it with the projected issues, so
 * Manual, Assisted and factory modes pick work by the same rules.
 */

/** Project options the rules read (`trackerOptions`). */
export interface ScheduleOptions {
  /** Leaves of any phase are eligible, not only the current one's. */
  workAheadOfPhase: boolean;
  /** When every leaf of the current phase is closed, the next phase's leaves become eligible. */
  advancePhasesAutomatically: boolean;
}

export interface ScheduleInput {
  /** The project's issues, open and closed (the projection's `tracker_issues`). */
  issues: TrackerIssue[];
  /** The project's phases (cycles), as the tracker last listed them. */
  phases: TrackerPhase[];
  options: ScheduleOptions;
  now: Date;
}

export interface Schedule {
  /** The phase whose dates hold `now` (or the latest one started), if any. */
  activePhase: TrackerPhase | null;
  /** The phases whose leaves are eligible: the active one and those advanced to (in order). */
  openPhases: TrackerPhase[];
  /** Open phases whose leaves are all closed (each has at least one leaf). */
  completedPhases: TrackerPhase[];
  /** Every leaf: the eligible ones first, by rank, then the others by key. */
  leaves: LeafEligibility[];
}

/** Whether a tracker has a lifecycle the scheduler applies to (NFR-3: GitHub has none). */
export function usesScheduler(caps: TrackerCapabilities): boolean {
  return caps.hierarchy > 0 || caps.dependencies || caps.phases;
}

const PRIORITY_RANK: Record<string, number> = { urgent: 0, high: 1, medium: 2, low: 3 };

/** A leaf is an issue without children; epics roll up from their leaves (FR-L6). */
export function isLeaf(issue: TrackerIssue): boolean {
  return !(issue.childCount && issue.childCount > 0);
}

export function issueKey(issue: TrackerIssue): string {
  return issue.key ?? `#${issue.number}`;
}

/** Work out eligibility, order and the open phases for one project. */
export function schedule(input: ScheduleInput): Schedule {
  const byKey = new Map(input.issues.map((i) => [issueKey(i), i]));
  const phases = orderPhases(input.phases);
  const leaves = input.issues.filter(isLeaf);
  const activePhase = currentPhase(phases, input.now);
  const openPhases: TrackerPhase[] = [];
  const completedPhases: TrackerPhase[] = [];
  if (activePhase) {
    let at = phases.indexOf(activePhase);
    for (;;) {
      const phase = phases[at];
      if (!phase) break;
      openPhases.push(phase);
      const own = leaves.filter((l) => l.phase?.id === phase.id);
      const done = own.length > 0 && own.every((l) => l.state === "closed");
      if (!done) break;
      completedPhases.push(phase);
      if (!input.options.advancePhasesAutomatically) break;
      at += 1;
    }
  }
  const open = new Set(openPhases.map((p) => p.id));
  const ctx: RuleContext = {
    byKey,
    open,
    activeIndex: activePhase ? phases.indexOf(activePhase) : -1,
    phaseIndex: new Map(phases.map((p, i) => [p.id, i])),
    workAhead: input.options.workAheadOfPhase,
  };
  const verdicts = leaves.map((leaf) => ({ leaf, reasons: reasonsFor(leaf, ctx) }));
  const eligible = verdicts
    .filter((v) => v.reasons.length === 0)
    .map((v) => v.leaf)
    .sort((a, b) => compareLeaves(a, b, byKey));
  const rankOf = new Map(eligible.map((l, i) => [issueKey(l), i + 1]));
  const out: LeafEligibility[] = verdicts.map(({ leaf, reasons }) => ({
    key: issueKey(leaf),
    number: leaf.number,
    eligible: reasons.length === 0,
    rank: rankOf.get(issueKey(leaf)) ?? null,
    reasons,
  }));
  out.sort((a, b) =>
    a.rank !== null && b.rank !== null
      ? a.rank - b.rank
      : a.rank !== null
        ? -1
        : b.rank !== null
          ? 1
          : a.key.localeCompare(b.key, undefined, { numeric: true }),
  );
  return { activePhase, openPhases, completedPhases, leaves: out };
}

/** Phases by start (undated last), then id: the order "next phase" follows. */
export function orderPhases(phases: TrackerPhase[]): TrackerPhase[] {
  const start = (p: TrackerPhase) =>
    p.startsAt ? Date.parse(p.startsAt) : Number.POSITIVE_INFINITY;
  return [...phases].sort(
    (a, b) => start(a) - start(b) || a.id.localeCompare(b.id, undefined, { numeric: true }),
  );
}

/**
 * The latest phase started by `now`: the one whose dates hold it or, between phases, the one
 * that ended last, so its unfinished leaves are not stranded. Undated phases never start.
 */
export function currentPhase(ordered: TrackerPhase[], now: Date): TrackerPhase | null {
  const t = now.getTime();
  let latestStarted: TrackerPhase | null = null;
  for (const p of ordered) {
    if (!p.startsAt || Date.parse(p.startsAt) > t) continue;
    latestStarted = p;
  }
  return latestStarted;
}

/**
 * The phase new work is filed into (FR-F9): the current phase while it runs, else (it ended) the
 * next one to start; null when there is neither.
 */
export function filingPhase(phases: TrackerPhase[], now: Date): TrackerPhase | null {
  const ordered = orderPhases(phases);
  const t = now.getTime();
  const current = currentPhase(ordered, now);
  if (current && (!current.endsAt || Date.parse(current.endsAt) > t)) return current;
  return ordered.find((p) => p.startsAt && Date.parse(p.startsAt) > t) ?? null;
}

interface RuleContext {
  byKey: Map<string, TrackerIssue>;
  /** Ids of the phases open for work. */
  open: Set<string>;
  activeIndex: number;
  phaseIndex: Map<string, number>;
  workAhead: boolean;
}

function reasonsFor(leaf: TrackerIssue, ctx: RuleContext): LeafIneligibleReason[] {
  const reasons: LeafIneligibleReason[] = [];
  // (a) open and not in the backlog
  if (leaf.state === "closed") {
    reasons.push({ code: "closed", text: "closed", keys: [] });
  } else if (leaf.stateType === "backlog") {
    reasons.push({ code: "backlog", text: "in the backlog", keys: [] });
  }
  // (b) every blocker closed; one the projection doesn't hold counts as open
  const waiting = (leaf.blockedBy ?? []).filter((k) => ctx.byKey.get(k)?.state !== "closed");
  if (waiting.length > 0) {
    reasons.push({ code: "blocked", text: `waiting on ${waiting.join(", ")}`, keys: waiting });
  }
  // (c) current phase, no phase, or work ahead of phase
  if (leaf.phase && !ctx.open.has(leaf.phase.id) && !ctx.workAhead) {
    const at = ctx.phaseIndex.get(leaf.phase.id);
    const when =
      at === undefined || ctx.activeIndex < 0 || at > ctx.activeIndex ? "next cycle" : "past cycle";
    reasons.push({ code: "other_phase", text: `${when} (${leaf.phase.name})`, keys: [] });
  }
  // (d) no canceled ancestor
  const canceled = canceledAncestor(leaf, ctx.byKey);
  if (canceled) {
    reasons.push({
      code: "canceled_ancestor",
      text: `${canceled} is canceled`,
      keys: [canceled],
    });
  }
  return reasons;
}

function isCanceled(issue: TrackerIssue): boolean {
  return (
    issue.stateType === "canceled" ||
    (issue.state === "closed" && issue.stateReason === "not_planned")
  );
}

function canceledAncestor(leaf: TrackerIssue, byKey: Map<string, TrackerIssue>): string | null {
  const seen = new Set<string>([issueKey(leaf)]);
  let parentKey = leaf.parentKey ?? null;
  while (parentKey && !seen.has(parentKey)) {
    seen.add(parentKey);
    const parent = byKey.get(parentKey);
    if (!parent) return null;
    if (isCanceled(parent)) return parentKey;
    parentKey = parent.parentKey ?? null;
  }
  return null;
}

function priorityRank(issue: TrackerIssue | undefined): number {
  return PRIORITY_RANK[issue?.priority?.toLowerCase() ?? ""] ?? 4;
}

function age(issue: TrackerIssue): number {
  return issue.createdAt ? Date.parse(issue.createdAt) : Number.POSITIVE_INFINITY;
}

/** Priority, then the parent's place (its priority, then its age), then age; number breaks ties. */
function compareLeaves(a: TrackerIssue, b: TrackerIssue, byKey: Map<string, TrackerIssue>): number {
  const pa = (a.parentKey && byKey.get(a.parentKey)) || a;
  const pb = (b.parentKey && byKey.get(b.parentKey)) || b;
  return (
    priorityRank(a) - priorityRank(b) ||
    priorityRank(pa) - priorityRank(pb) ||
    age(pa) - age(pb) ||
    pa.number - pb.number ||
    age(a) - age(b) ||
    a.number - b.number
  );
}
