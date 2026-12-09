import {
  type FactoryItem,
  type FactoryLoop,
  type FactoryLoopState,
  isFactoryMode,
  type Project,
} from "@codeden/contracts";
import { errorMessage } from "../errors";
import { builderWanted, chooseAgent } from "./agent-choice";
import { archiveFinished, sweepFailedSessions } from "./cleanup";
import { closedIssueOf, closedIssueReason, settleClosedIssues } from "./closed-issues";
import { budgetSpend, type FactoryContext, visionOf } from "./context";
import { advanceDrain } from "./drain";
import { fileDueFollowUps } from "./follow-ups";
import { itemHeld, settleHolds } from "./hold";
import { classifyPending, intakeFailedChecks, intakeIssues } from "./intake";
import { enforceItemBudgets } from "./item-budget";
import { settleLateStarts } from "./late-start";
import { briefLessons } from "./lessons";
import { openPrFiles, scheduleOrder } from "./overlap";
import { advanceOwned } from "./owned";
import { budgetExceeded, localDay, mayBuild, rankedQueueOrder } from "./policy";
import { advanceBuilding, advanceWatching, inMergeOrder } from "./progress";
import { type BriefDocuments, DOCUMENTS_UNREAD_NOTE } from "./prompts-documents";
import { advanceQueue } from "./queue-pass";
import { closeReplacedPrs } from "./rebuild";
import { recoverInfraFailures } from "./recover";
import { resumeWhenGreen, reviseAfterReverts } from "./revert";
import { startQueuedReverts } from "./revert-start";
import { advanceScout } from "./scout";
import { claimSlot } from "./slots";
import { settleSpecInbox } from "./spec-approval";
import { closeEarlyPrs } from "./spec-early-pr";
import { closeSplitPrs } from "./split";
import { settleSpotCheckInbox } from "./spot-checks";
import { OWNED_STAGES } from "./store";
import { mayAutoMerge } from "./trust";
import { recoverTurnRaceFailures } from "./turn-race";
import { advanceVerifying } from "./verify";
import { finishesOpenWork, unopenedBuilds, wipOf, wipText } from "./wip";

export { FACTORY_LABEL } from "./intake";

/** What a tick needs besides the context: the daily digest hook. */
export interface TickHooks {
  /** Write the digest for `day` (called once when the day rolls over). */
  digest(project: Project, loop: FactoryLoop, day: string): Promise<unknown>;
}

/**
 * One step of a project's factory loop (§10.1). The server drives the state machine and
 * enforces the limits; agents only do the judgement. Safe to call at any time and after a
 * restart: every step reads the persisted state and moves it forward.
 *
 * Order: work in flight moves first (watch, build, verify), finished work's sessions are
 * archived, then intake (new issues, failed checks on main), Identify type, the free agents
 * take the queue, and last the dark factory's scout gets whatever agents are still free. Who
 * gets a free agent is decided by `slots.ts` (reviews, then fixes and rebases, then builds,
 * then the scout), whatever the order the steps run in. Issues held out of the loop (`hold.ts`)
 * are neither taken in nor started; work already under way carries on.
 */
export async function runTick(
  ctx: FactoryContext,
  projectId: string,
  hooks: TickHooks,
): Promise<FactoryLoop> {
  const project = ctx.projects.get(projectId);
  const now = ctx.now();
  let loop = ctx.store.loopOrNew(projectId, now);
  const killed = project.killSwitch || ctx.settings.get().factory.killSwitch;
  if (!isFactoryMode(project.autonomyMode) || project.archivedAt) {
    if (loop.state !== "idle" && loop.state !== "stopped") loop = { ...loop, state: "idle" };
    return save(ctx, { ...loop, drain: null }, now);
  }
  if (killed) return save(ctx, { ...loop, state: "stopped", drain: null }, now);
  if (loop.state === "stopped") loop = { ...loop, state: "idle" };

  // Day rollover: digest for the day that ended, fresh counters; a budget pause ends.
  const today = localDay(now);
  if (loop.day !== today) {
    if (loop.lastDigestDay !== loop.day) {
      await hooks.digest(project, loop, loop.day);
      loop = { ...loop, lastDigestDay: loop.day };
    }
    loop = { ...loop, day: today, mergesToday: 0 };
    if (loop.state === "paused" && loop.pausedReason?.startsWith("daily")) {
      loop = { ...loop, state: "idle", pausedReason: null };
    }
  }

  // Who is installed and signed in: detected again in the background every few minutes.
  ctx.sessions.refreshAvailability();
  // Work that waited for an agent on the last tick gets the free slots first (`slots.ts`).
  ctx.slots.beginTick(projectId);
  // CI on the default branch is read from GitHub again, once for the whole tick (`main-ci.ts`).
  ctx.mainCi.beginTick(projectId);
  // Failed items whose issue was closed (on GitHub or in the tracker) have nothing left to decide: they settle
  // first, so none of them is put back or waits on a person.
  settleClosedIssues(ctx, project);
  // Records of holds whose label is gone (or whose issue closed) are dropped (`hold.ts`).
  loop = settleHolds(ctx, projectId, loop);
  // Sessions that started after their runner left the start unanswered are adopted by the work
  // still waiting for them, or stopped when another took their place (`late-start.ts`), before
  // anything below replaces them.
  await settleLateStarts(ctx, project, loop).catch((error: unknown) =>
    ctx.log?.(`factory: sessions that started late: ${errorMessage(error)}`),
  );
  // Items that failed for a reason outside their code go back by themselves (builders that
  // must carry on wait until after the reviews, fixes and rebases, below). While the factory
  // drains (`drain.ts`), only the drain's own work does.
  const failedAtStart = new Set(ctx.store.items(projectId, ["failed"]).map((i) => i.id));
  const drainedAtStart = loop.drain ? new Set(loop.drain.itemIds) : undefined;
  loop = await recoverInfraFailures(ctx, project, loop, { resume: false, only: drainedAtStart });
  // Work that reached the per-item spend cap stops before it takes another step, also while
  // paused or draining (in-flight work moves on then).
  loop = await enforceItemBudgets(ctx, project, loop);
  // A revert whose agent couldn't start starts again, ahead of all other work, also while the
  // regression pauses the loop (`revert-start.ts`).
  loop = await startQueuedReverts(ctx, project, loop);
  // Items already in flight move on even while paused (merges stay blocked, reverts excepted).
  // Watch merges first, then builds, then verification, so a PR found while building is
  // verified in the same step and a fresh merge is watched from the next one. Then the merge
  // queue merges every PR that is ready (`queue-pass.ts`), and the PRs of failed and escalated
  // items, which wait for a person, are kept free of conflicts.
  for (const stage of ["watching", "building", "verifying", ...OWNED_STAGES] as const) {
    const inStage = ctx.store.items(projectId, [stage]);
    for (const item of stage === "watching" ? inMergeOrder(inStage) : inStage) {
      loop = await step(ctx, item, loop, () => {
        if (stage === "building") return advanceBuilding(ctx, project, loop, item);
        if (stage === "verifying") return advanceVerifying(ctx, project, loop, item);
        if (stage === "watching") return advanceWatching(ctx, project, loop, item);
        return advanceOwned(ctx, project, loop, item);
      });
    }
    if (stage === "verifying") loop = await advanceQueue(ctx, project, loop);
  }
  // A regression pause with no revert on its way any more ends once CI on the default branch is
  // green again, whatever fixed it (`revert.ts`).
  loop = await resumeWhenGreen(ctx, project, loop);
  // Work whose revert merged (and CI on the default branch is green again) goes back to its
  // builder as a revise round (`revert.ts`), also while paused, like any revise round.
  await reviseAfterReverts(ctx, project).catch((error: unknown) =>
    ctx.log?.(`factory: revise rounds after reverts: ${errorMessage(error)}`),
  );
  // PRs a rebuild or an integrator replaced are closed, whatever their item's stage by now.
  await closeReplacedPrs(ctx, project).catch((error: unknown) =>
    ctx.log?.(`factory: closing replaced PRs: ${errorMessage(error)}`),
  );
  // PRs opened before their spec was approved: adopted after it, or closed once the work stopped.
  await closeEarlyPrs(ctx, project).catch((error: unknown) =>
    ctx.log?.(`factory: settling PRs opened before the spec: ${errorMessage(error)}`),
  );
  // Split items whose PR the code host refused to close when they split: tried again each tick.
  await closeSplitPrs(ctx, project).catch((error: unknown) =>
    ctx.log?.(`factory: closing split PRs: ${errorMessage(error)}`),
  );
  // Merged work's review follow-ups are held for the scout or become issues (dark factory), also
  // while paused.
  await fileDueFollowUps(ctx, project, loop).catch((error: unknown) =>
    ctx.log?.(`factory: filing follow-ups: ${errorMessage(error)}`),
  );
  // Finished work gives back its sessions and worktrees, also while paused; once after the
  // upgrade, so do the failed sessions earlier versions left behind (#411).
  archiveFinished(ctx, projectId);
  loop = sweepFailedSessions(ctx, projectId, loop);
  // Requests to approve a spec that waits for nothing any more are resolved.
  settleSpecInbox(ctx, projectId);
  // The one "N merges to spot-check" item follows the merges set aside and the checks recorded.
  settleSpotCheckInbox(ctx, project);
  // Once the work settled above closed the active phase's last leaf, the phase closes through the
  // shared lifecycle scheduler (FR-F6), before intake and assignment, so with "Advance phases
  // automatically" the next phase's leaves are taken on in this same tick. The scheduler sends a
  // phase's summary once, also across restarts; trackers without phases are left alone (NFR-3).
  try {
    ctx.closePhases?.(project);
  } catch (error) {
    ctx.log?.(`factory: closing phases: ${errorMessage(error)}`);
  }
  // A drain whose work is all done stops the loop here (also while paused).
  if (loop.drain) {
    loop = await advanceDrain(ctx, project, loop);
    if (loop.state === "stopped") return save(ctx, loop, now);
  }

  if (loop.state !== "paused") {
    const spend = budgetSpend(ctx, projectId, today, project.factoryLimits);
    const over = budgetExceeded(spend, project.factoryLimits);
    if (over) loop = { ...loop, state: "paused", pausedReason: over };
  }
  if (loop.state === "paused") return save(ctx, loop, now);

  // While draining nothing new is taken on: no intake, no classification, no scout, and only
  // the drain's own items may claim an agent (a fresh builder after its builder was lost, or a
  // rebuild). The slot order (`slots.ts`) is the same; nothing else is in it.
  const drained = loop.drain ? new Set(loop.drain.itemIds) : undefined;
  if (!drained) {
    loop = await intakeIssues(ctx, project, loop);
    loop = await intakeFailedChecks(ctx, project, loop);
    await classifyPending(ctx, project);
  }
  // Builders of work that failed for a reason outside its code, or whose builder was marked
  // failed by a message racing its turn, carry on: ahead of new work for the free agents.
  const resumable = drained ? new Set([...failedAtStart].filter((id) => drained.has(id))) : null;
  loop = await recoverInfraFailures(ctx, project, loop, {
    resume: true,
    only: resumable ?? failedAtStart,
  });
  await recoverTurnRaceFailures(ctx, project, loop, drained);
  await assignAgents(ctx, project, loop, drained);
  if (project.autonomyMode === "dark_factory" && !drained) {
    loop = await advanceScout(ctx, project, loop);
  }
  return save(ctx, { ...loop, state: deriveState(ctx, projectId, loop) }, now);
}

/** One item's step: an error is noted on the item and never stops the tick. */
async function step(
  ctx: FactoryContext,
  item: FactoryItem,
  loop: FactoryLoop,
  run: () => Promise<FactoryLoop>,
): Promise<FactoryLoop> {
  try {
    return await run();
  } catch (error) {
    ctx.log?.(`factory: ${item.id}: ${errorMessage(error)}`);
    ctx.store.updateItem(item.id, (i) => ({ ...i, note: `Loop error: ${errorMessage(error)}` }));
    return loop;
  }
}

/** Ticks that change nothing append nothing (the status shows the tick time from memory). */
function save(ctx: FactoryContext, loop: FactoryLoop, now: Date): FactoryLoop {
  return ctx.store.saveTick(loop, now.toISOString());
}

/** The loop state the panel shows: draining, else the most advanced stage with work in it. */
function deriveState(ctx: FactoryContext, projectId: string, loop: FactoryLoop): FactoryLoopState {
  if (loop.drain) return "draining";
  const active = ctx.store.items(projectId, ["building", "verifying", "watching"]);
  if (active.some((i) => i.stage === "verifying" || i.stage === "watching")) return "verifying";
  if (active.some((i) => i.stage === "building")) return "building";
  if (loop.scout.round) return "discovering";
  return "idle";
}

/** Notes the scheduler writes on queued items (replaced or cleared as things change). */
const HOLD_NOTE = /^(Waiting: finishing open work|Deferred: likely overlaps)/;

/** Say why a queued item waits (`note`), or clear such a note once it no longer holds (null). */
function scheduleNote(ctx: FactoryContext, itemId: string, note: string | null): void {
  ctx.store.updateItem(
    itemId,
    (i) => {
      if (note) return { ...i, note };
      return i.note && HOLD_NOTE.test(i.note) ? { ...i, note: null } : i;
    },
    { touch: false },
  );
}

/** Record why the lifecycle scheduler holds a queued item back, or clear it (undefined). */
function markIneligible(
  ctx: FactoryContext,
  itemId: string,
  reasons: FactoryItem["ineligible"],
): void {
  ctx.store.updateItem(
    itemId,
    ({ ineligible: _, ...i }) => (reasons?.length ? { ...i, ineligible: reasons } : i),
    { touch: false },
  );
}

/** While auto-merge is on: merges today plus work in flight stay under the daily merge cap. */
function underMergeCap(
  ctx: FactoryContext,
  project: Project,
  loop: FactoryLoop,
  item: FactoryItem,
) {
  if (!mayAutoMerge(item, project.factoryLimits)) return true;
  const inFlight = ctx.store
    .items(project.id, ["building", "verifying"])
    .filter((i) => mayAutoMerge(i, project.factoryLimits)).length;
  return mayBuild(loop.mergesToday, inFlight, project.factoryLimits);
}

/**
 * The orchestrator of the swarm: give queued items to free agents, within the agent limit (new
 * builds come after reviews, fixes and rebases, `slots.ts`), the work-in-progress limit
 * (`wip.ts`) and, while auto-merge is on, the daily merge cap. Items that clearly overlap an open
 * PR wait behind those that don't (`overlap.ts`). An item whose issue was closed meanwhile stops.
 * Every build that will open a PR takes room under the work-in-progress limit, those started
 * earlier and those this tick starts, so the limit is never overshot. While draining, `only` the
 * drain's items are considered; the rest of the queue is left as it is. Queued reverts aren't
 * builds: they start first, on their own (`revert-start.ts`).
 */
async function assignAgents(
  ctx: FactoryContext,
  project: Project,
  loop: FactoryLoop,
  only?: ReadonlySet<string>,
) {
  const wip = wipOf(ctx, project, loop);
  let building = unopenedBuilds(ctx, project.id);
  const verdicts = ctx.eligibility?.(project) ?? null;
  const verdictOf = (i: FactoryItem) =>
    verdicts && i.source === "issue" && i.issue ? verdicts.get(i.issue.number) : undefined;
  const queued = ctx.store
    .items(project.id, ["backlog"])
    // A held item stays parked until its issue is released (`hold.ts`).
    .filter((i) => i.source !== "revert" && (!only || only.has(i.id)) && !itemHeld(ctx, i))
    // A leaf the lifecycle scheduler holds back waits, saying why (FR-F2); work that finishes
    // open work is never held back by it. One whose issue closed isn't held either: it finishes
    // below (CDEN-286).
    .filter((i) => {
      const verdict = verdictOf(i);
      const held =
        verdict &&
        !verdict.eligible &&
        !finishesOpenWork(ctx, i) &&
        !closedIssueOf(ctx, project.id, i);
      markIneligible(ctx, i.id, held ? verdict.reasons : undefined);
      return !held;
    });
  const order = rankedQueueOrder((i: FactoryItem) => verdictOf(i)?.rank);
  const queue = scheduleOrder(queued.sort(order), openPrFiles(ctx, project));
  const vision = visionOf(project).text;
  let full = false;
  for (const { item, overlap } of queue) {
    if (closedIssueOf(ctx, project.id, item)) {
      ctx.store.updateItem(item.id, (i) => ({
        ...i,
        stage: "rejected",
        reason: closedIssueReason(ctx, project.id),
        finishedAt: ctx.now().toISOString(),
      }));
      continue;
    }
    const takesRoom = !finishesOpenWork(ctx, item);
    if (takesRoom && wip.openPrs + building >= wip.limit) {
      scheduleNote(ctx, item.id, `Waiting: ${wipText(wip, building).replace(/^F/, "f")}`);
      continue;
    }
    if (!full && underMergeCap(ctx, project, loop, item)) {
      if (claimSlot(ctx, project, "build", `build:${item.id}`, { ordered: true })) {
        const started = await startBuilder(ctx, project, item, vision, loop);
        if (started && takesRoom) building++;
        continue;
      }
      full = true;
    }
    const deferred =
      overlap && `Deferred: likely overlaps open PR #${overlap.pr} (${overlap.path})`;
    scheduleNote(ctx, item.id, deferred || null);
  }
}

/**
 * The issue's and its ancestors' linked documents for the brief (FR-L10), read here when the brief
 * is built, never in the sync loop (NFR-2). Empty for a tracker without documents (GitHub). A
 * failed read is logged and the builder starts without them (the issue and the vision still
 * stand), with its brief and the item's note saying they are missing (CDEN-176).
 */
async function briefDocuments(ctx: FactoryContext, item: FactoryItem): Promise<BriefDocuments> {
  if (!item.issue || !ctx.issues.linkedDocuments) return [];
  try {
    return await ctx.issues.linkedDocuments(item.projectId, item.issue.number);
  } catch (error) {
    ctx.log?.(`factory: linked documents of ${item.issue.key}: ${errorMessage(error)}`);
    return { unread: true };
  }
}

/**
 * Start a builder for a queued item; true when the item is building. Docs items build on the
 * docs builder's provider and model when one is chosen, the rest on the builder's
 * (`agent-choice.ts`); an unavailable provider is skipped, and with none available it waits.
 */
async function startBuilder(
  ctx: FactoryContext,
  project: Project,
  item: FactoryItem,
  vision: string,
  loop: FactoryLoop,
): Promise<boolean> {
  const choice = chooseAgent(ctx, project, builderWanted(item, loop.tuning), "build");
  if ("waiting" in choice) {
    ctx.store.updateItem(item.id, (i) => ({ ...i, note: choice.waiting }));
    return false;
  }
  const { provider, model } = choice;
  try {
    const lessons = await briefLessons(ctx, item);
    const documents = await briefDocuments(ctx, item);
    const res = await ctx.sessions.startBuilder(item, vision, provider, model, lessons, documents);
    if (res.status === "conflict") {
      const other = res.existing.map((w) => w.workKey).join(", ");
      ctx.store.updateItem(item.id, (i) => ({
        ...i,
        note: `Waiting: overlaps running work (${other})`,
      }));
      return false;
    }
    if (res.status !== "started" && res.status !== "queued") return false;
    const session = ctx.repo.find(res.sessionId)?.session;
    ctx.store.updateItem(item.id, (i) => ({
      ...i,
      stage: "building",
      builderSessionId: res.sessionId,
      builderProvider: session?.provider ?? (provider === "auto" ? null : provider),
      note: "unread" in documents ? DOCUMENTS_UNREAD_NOTE : null,
    }));
    return true;
  } catch (error) {
    ctx.store.updateItem(item.id, (i) => ({
      ...i,
      note: `Build not started: ${errorMessage(error)}`,
    }));
    return false;
  }
}
