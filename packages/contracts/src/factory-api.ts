import { z } from "zod";
import { GitHubIssueRef, GitHubPrRef, Id, ProviderId, Timestamp } from "./common";
import { AutonomyMode, FactoryLimits, FactoryLoopState, MergePath } from "./factory";
import { FactoryItemCost } from "./factory-cost";
import { DigestFollowUps, FactoryFollowUp, ReviewFollowUps } from "./factory-follow-ups";
import { FactoryHeldIssue, FactoryHold, FactoryStop } from "./factory-hold";
import {
  DigestLesson,
  FactoryLesson,
  LESSON_MAX,
  LESSONS_DESCRIPTION,
  LESSONS_PER_VERDICT,
} from "./factory-lessons";
import {
  Classification,
  DiscoveryArea,
  Investigation,
  PipelineStep,
  ScoutState,
  ScoutStatus,
  SpecApproval,
  SpecApprovalState,
  WorkTrust,
  WorkType,
} from "./factory-pipeline";
import { FactoryFailureKind, FactoryPrEntry } from "./factory-prs";
import { FactoryGroupRef, FactoryGroupStats } from "./factory-scorecard";
import {
  DigestSpotChecks,
  FactorySpotChecks,
  SpotCheck,
  SpotCheckPercent,
} from "./factory-spot-checks";
import { LeafIneligibleReason } from "./lifecycle-scheduler";

/**
 * The factory loop of software-factory and dark-factory projects (§10.1): work items, merge
 * checks, the reviewer's verdict, the loop record, the vision and the HTTP shapes of
 * `/api/.../factory`. Both modes are experimental. The pipelines themselves are in
 * `factory-pipeline.ts`.
 */

/** Modes in which the factory loop runs. */
export const FACTORY_MODES = ["software_factory", "dark_factory"] as const satisfies AutonomyMode[];

/** True for the software factory and the dark factory. */
export function isFactoryMode(mode: AutonomyMode): boolean {
  return (FACTORY_MODES as readonly string[]).includes(mode);
}

/** Where a work item came from: an issue, the scout, a failed check on main, a revert. */
export const FactoryItemSource = z.enum(["discovery", "issue", "failed_check", "revert"]);
export type FactoryItemSource = z.infer<typeof FactoryItemSource>;

/**
 * Where a work item is in its life (the pipeline step is derived from it, see `pipelineStep`):
 * - `candidate`: received, waiting to be classified (Identify type)
 * - `ignored`: an issue by an untrusted author; nothing runs until someone lets it in
 * - `backlog`: classified, waiting for a free agent
 * - `building` (reproduce or analyze, then implement), `verifying` (merge checks, the review,
 *   then ready to merge), `watching` (merged automatically, main CI watched)
 * - `merged` (done), `reverted`, `rejected` (not reproduced, declined, closed), `failed`
 *   (merge checks), `escalated` (touches a protected area: yours to merge), `split` (too big:
 *   its issue was split into child issues in the tracker, which the factory builds instead)
 */
export const FactoryItemStage = z.enum([
  "candidate",
  "ignored",
  "backlog",
  "building",
  "verifying",
  "watching",
  "merged",
  "reverted",
  "rejected",
  "failed",
  "escalated",
  "split",
]);
export type FactoryItemStage = z.infer<typeof FactoryItemStage>;

/**
 * A leaf's split (FR-F5): when the size check asked for it, and the keys of the child issues the
 * approved breakdown created (empty while the proposal waits for approval).
 */
export const FactoryItemSplit = z.object({
  requestedAt: Timestamp,
  childKeys: z.array(z.string()),
});
export type FactoryItemSplit = z.infer<typeof FactoryItemSplit>;

/** The merge checks; all must pass before an automatic merge. */
export const MergeCheckName = z.enum([
  "ci",
  "tests",
  "test_results",
  "review",
  "security",
  "ui_evidence",
  "size",
  "protected_paths",
]);
export type MergeCheckName = z.infer<typeof MergeCheckName>;

export const MergeCheckState = z.enum(["pending", "pass", "fail", "skipped"]);
export type MergeCheckState = z.infer<typeof MergeCheckState>;

/** One recorded merge-check result. */
export const MergeCheck = z.object({
  name: MergeCheckName,
  state: MergeCheckState,
  detail: z.string().nullable(),
  /** A failure that needs a human (protected area) rather than a fix. */
  escalate: z.boolean().default(false),
  at: Timestamp,
});
export type MergeCheck = z.infer<typeof MergeCheck>;

/** Longest review summary stored with a verdict; a longer one is stored truncated. */
export const REVIEW_SUMMARY_MAX = 20_000;

/** Ends a review summary that was cut to `REVIEW_SUMMARY_MAX`. */
export const REVIEW_SUMMARY_TRUNCATED = "… (truncated)";

/**
 * A review summary as stored: unchanged up to `REVIEW_SUMMARY_MAX` characters, otherwise cut
 * to fit and ended with `REVIEW_SUMMARY_TRUNCATED`. A verdict is never lost over its length.
 */
export function truncateReviewSummary(summary: string): string {
  if (summary.length <= REVIEW_SUMMARY_MAX) return summary;
  let kept = summary.slice(0, REVIEW_SUMMARY_MAX - REVIEW_SUMMARY_TRUNCATED.length - 1);
  // Don't leave half of a surrogate pair (an emoji) at the cut.
  if (/[\uD800-\uDBFF]$/.test(kept)) kept = kept.slice(0, -1);
  return `${kept.trimEnd()} ${REVIEW_SUMMARY_TRUNCATED}`;
}

/** The independent reviewer's structured verdict (`factory_submit_review`), as stored. */
export const ReviewVerdict = z.object({
  verdict: z.enum(["approve", "request_changes", "reject"]),
  summary: z.string().min(1).max(REVIEW_SUMMARY_MAX),
  /** One entry per acceptance criterion. */
  criteria: z
    .array(z.object({ criterion: z.string(), met: z.boolean(), note: z.string().optional() }))
    .default([]),
  vision: z.object({ aligned: z.boolean(), note: z.string().optional() }),
  tests: z.object({
    adequate: z.boolean(),
    /** True when the change needs no tests (docs, config, copy). */
    notNeeded: z.boolean().optional(),
    note: z.string().optional(),
  }),
  security: z.object({
    /**
     * Blocking: each must be fixed in this pull request before it merges (the `security` merge
     * check fails while any is listed), so an `approve` never lists one. What can wait goes in
     * `followUps`.
     */
    concerns: z
      .array(z.string())
      .default([])
      .describe(
        "Blocking: security problems this pull request must fix before it merges (the merge waits on them), so never with `approve`. Anything that can wait goes in `followUps`.",
      ),
  }),
  /**
   * Non-blocking findings that can wait for their own issue (`factory-follow-ups.ts`). Absent on
   * verdicts stored before they existed.
   */
  followUps: ReviewFollowUps.optional(),
  /**
   * What stops an approval, with `request_changes`. `pr` (the default, when absent): something
   * wrong with the pull request (a defect, a missing criterion, red CI). `environment`: only the
   * reviewer's own local environment (missing or corrupted dependencies, timeouts under load)
   * couldn't verify the change. Then CI on the PR's head is the authority for the full suite: the
   * factory never sends the verdict to the author as a revise round.
   */
  blockers: z
    .enum(["pr", "environment"])
    .optional()
    .describe(
      "With `request_changes`: `pr` (default) when something is wrong with the pull request; `environment` when only your local environment couldn't verify it (broken dependencies, timeouts). CI on the PR's head is the authority for the full suite, so an `environment` verdict isn't sent to the author: you get the CI result instead.",
    ),
  /**
   * General, reusable rules for the repository the reviewer found worth remembering, not findings
   * about this change alone (see `factory-lessons.ts`). The factory keeps them as the project's
   * lessons, and later builders and reviewers get them in their briefs. Verdicts stored before
   * lessons existed have none.
   */
  lessons: z
    .array(z.string().min(1).max(LESSON_MAX))
    .max(LESSONS_PER_VERDICT)
    .default([])
    .describe(LESSONS_DESCRIPTION),
});
export type ReviewVerdict = z.infer<typeof ReviewVerdict>;
export type ReviewVerdictInit = z.input<typeof ReviewVerdict>;

/**
 * What a reviewer sends to `factory_submit_review`: a `ReviewVerdict` whose summary has no
 * upper bound and whose lessons have no limits, so a review is never rejected over them; the tool
 * stores them with `truncateReviewSummary` and `cleanLessons`.
 */
export const ReviewVerdictSubmission = ReviewVerdict.extend({
  summary: z
    .string()
    .min(1)
    .describe(
      `What you found, specifically. Up to ${REVIEW_SUMMARY_MAX.toLocaleString("en-US")} characters are stored; anything longer is cut and marked "${REVIEW_SUMMARY_TRUNCATED}".`,
    ),
  lessons: z.array(z.string()).default([]).describe(LESSONS_DESCRIPTION),
});
export type ReviewVerdictSubmission = z.infer<typeof ReviewVerdictSubmission>;

/** A work item of the factory loop. */
export const FactoryItem = z.object({
  id: Id,
  projectId: Id,
  /** `issue:<n>` once its issue exists (`factory:<slug>` before). */
  workKey: z.string().min(1),
  title: z.string().min(1),
  /** The issue body, or why it matters as the scout described it. */
  summary: z.string(),
  source: FactoryItemSource,
  area: DiscoveryArea.nullable(),
  acceptanceCriteria: z.array(z.string()),
  /** Priority, 0..1 (higher first); null for issues, which queue in order of arrival. */
  score: z.number().min(0).max(1).nullable(),
  stage: FactoryItemStage,
  /** The pipeline (bug, feature, docs); null until classified. */
  type: WorkType.nullable().default(null),
  classification: Classification.nullable().default(null),
  /** Whether the factory may act on it by itself (see `WorkTrust`). */
  trust: WorkTrust.default("trusted"),
  /** GitHub login of the issue's author, when it came from an issue. */
  author: z.string().nullable().default(null),
  /**
   * Who let an untrusted issue in: a person (`user`), the PM (`pm`), or nobody by hand, because
   * the issue was delegated to CodeDen on the tracker (`delegation`, FR-F1).
   */
  admittedBy: z.enum(["user", "pm", "delegation"]).nullable().default(null),
  /** The bug's reproduction or the feature's analysis, once the builder reported it. */
  investigation: Investigation.nullable().default(null),
  /**
   * A person's approval of the feature's spec before it is built (`FactoryTuning.specApproval`);
   * null when the spec needed none (approval off, a dark factory, or not a feature).
   */
  specApproval: SpecApproval.nullable().default(null),
  issue: GitHubIssueRef.nullable(),
  pr: GitHubPrRef.nullable(),
  builderSessionId: Id.nullable(),
  builderProvider: ProviderId.nullable(),
  reviewerSessionId: Id.nullable(),
  reviewerProvider: ProviderId.nullable(),
  /** Set when the reviewer had to run on the author's provider. */
  reviewerNote: z.string().nullable(),
  review: ReviewVerdict.nullable(),
  /**
   * Why its review's lessons weren't kept: someone the project doesn't trust commented on its
   * issue or pull request, or GitHub couldn't be read to tell. Null when they were kept, or when
   * there were none.
   */
  lessonsNote: z.string().nullable().default(null),
  /**
   * The review's follow-ups, taken from the verdict on record when the pull request merged, each
   * with the issue that tracks it once filed (by the dark factory, or with "File issue").
   */
  followUps: z.array(FactoryFollowUp).default([]),
  /**
   * The spot-check of its merge (`factory-spot-checks.ts`): set when it merged and was set aside
   * for a person's quick look, then what they found. Null when its merge wasn't sampled.
   */
  spotCheck: SpotCheck.nullable().default(null),
  checks: z.array(MergeCheck),
  /** Fix rounds after failed merge checks. */
  attempts: z.int().nonnegative(),
  /** Why it was rejected, failed or escalated. */
  reason: z.string().nullable(),
  /**
   * A stop made on purpose with a reason (`stop_session` on its builder or reviewer, see
   * `FactoryStop`): the item stops as that call, never as a failure that counts towards the pause.
   * Null when nobody stopped it that way; Retry clears it.
   */
  stop: FactoryStop.nullable().default(null),
  /** Why it failed or was escalated: its own work, the infrastructure, or stuck until a person looks (see `FactoryFailureKind`). */
  failureKind: FactoryFailureKind.nullable().default(null),
  /**
   * The pull request a rebuild replaced: after three requests to rebase it still conflicted, so
   * the work was redone from the default branch and that PR is closed once the new one opens.
   * Set means the item's one rebuild is used.
   */
  rebuiltFrom: GitHubPrRef.nullable().default(null),
  /**
   * The split of a leaf too big to build in one go (FR-F5), on trackers whose issues nest: set
   * when the size check asked the PM for a split, then the children once a breakdown is applied
   * (the item is then `split`). Null otherwise, and always on GitHub projects (NFR-3).
   */
  split: FactoryItemSplit.nullable().default(null),
  /** Last thing the loop noted about it (waiting on a conflict, merge budget, ...). */
  note: z.string().nullable(),
  /**
   * Why the lifecycle scheduler holds this queued item back (FR-F2): "waiting on CDEN-7", "next
   * cycle (Cycle 4)". Set only on queued items of a tracker with a lifecycle whose leaf is not
   * eligible; absent when it is eligible, once it starts, and on GitHub projects (NFR-3).
   */
  ineligible: z.array(LeafIneligibleReason).optional(),
  mergeSha: z.string().nullable(),
  /**
   * How the merge queue merged it (see `MergePath`); null until the factory merges it, and for
   * a merge a person made on GitHub.
   */
  mergePath: MergePath.nullable().default(null),
  /** For revert items: the item whose merge is reverted. */
  revertOf: Id.nullable(),
  /** When the PM was asked to triage it. */
  triageRequestedAt: Timestamp.nullable(),
  /** Timestamps of nudges sent to the builder or reviewer (keyed by purpose). */
  nudges: z.record(z.string(), Timestamp).default({}),
  /**
   * Why the PM let this item go over the size limit (an initial scaffold, a stack migration:
   * work that can't be split). The size check then passes; every other check still applies.
   */
  largeChange: z.string().nullable().default(null),
  /**
   * When the factory archived the item's builder and reviewer sessions after it finished, which
   * removes their worktrees (the branch and transcript stay); null until then. Set once, so a
   * session someone unarchives stays unarchived. Retry clears it.
   */
  sessionsArchivedAt: Timestamp.nullable().default(null),
  /**
   * Sessions of attempts before a retry that weren't archived yet. The factory archives them
   * once none of them is busy (a turn is never cut off), then empties the list.
   */
  earlierSessionIds: z.array(Id).default([]),
  /**
   * Every session that ever worked on the item (builders, reviewers, integrators, earlier
   * attempts), for its cost (`FactoryItemCost`). The store adds the builder, reviewer and earlier
   * sessions on every write, so a session cleared from those fields stays here; it only grows.
   * Items saved before it existed have none (their cost also finds sessions by work key).
   */
  sessionIds: z.array(Id).default([]),
  /**
   * When spend toward the per-item cap (`FactoryLimits.itemBudget`) starts counting: null counts
   * from the start. A retry sets it, so retried work gets a fresh allowance; the item's cost
   * still shows everything it spent.
   */
  itemBudgetSince: Timestamp.nullable().default(null),
  /**
   * When the item entered its current pipeline step (`pipelineStep`), for "how long has it been
   * here" on the Factory view. Set on creation and whenever the step changes; null on items
   * saved before it existed (readers fall back to `updatedAt`).
   */
  stepSince: Timestamp.nullable().default(null),
  createdAt: Timestamp,
  updatedAt: Timestamp,
  mergedAt: Timestamp.nullable(),
  finishedAt: Timestamp.nullable(),
});
export type FactoryItem = z.infer<typeof FactoryItem>;

/** Size limit defaults before 0.4.4, upgraded to the current defaults when a loop is read. */
export const LEGACY_SIZE_LIMITS = { maxChangedLines: 800, maxChangedFiles: 40 } as const;

/**
 * What a review does when the provider chosen for it is unavailable (not installed, not signed
 * in, at its usage limit, or it just failed to run):
 * - `builder`: review on the builder's provider and model, in a fresh session;
 * - `any`: review on any available provider;
 * - `wait`: wait until the chosen provider is available again.
 * With no provider available at all, every choice waits.
 */
export const ReviewerFallback = z.enum(["builder", "any", "wait"]);
export type ReviewerFallback = z.infer<typeof ReviewerFallback>;

/** Knobs of the loop beyond the required limits; all have safe defaults. */
export const FactoryTuning = z.object({
  /**
   * Largest change merged automatically: added + deleted lines, not counting lockfiles and
   * generated or vendored files. `null`: no limit.
   */
  maxChangedLines: z.int().positive().nullable().default(5_000),
  /** Most files changed (same files not counted). `null` (the default): no limit. */
  maxChangedFiles: z.int().positive().nullable().default(null),
  /** CI must report and pass; a repository without CI cannot auto-merge. */
  requireCi: z.boolean().default(true),
  /** Security/dependency scan run in the builder's worktree (e.g. `pnpm audit --prod`). */
  auditCommand: z.string().min(1).nullable().default(null),
  /** Revise rounds (failed review or merge checks) before an item fails. */
  maxFixAttempts: z.int().nonnegative().default(2),
  /**
   * The work-in-progress limit: most open, unmerged factory pull requests (being built on,
   * checked, reviewed, revised or rebased, rebuilt, or waiting to be merged) before the factory
   * starts no new work. At or above it, no new build starts from the queue (repairs of the
   * default branch excepted), the dark factory's scout files nothing, and free agents go to
   * reviews, fixes and rebases until a PR merges or closes. PRs of work that failed or was
   * escalated and waits for a person don't count; one that failed for a reason outside its code
   * (it goes back by itself) does. `null` (the default): the agent limit (`maxConcurrentSessions`).
   */
  maxOpenPrs: z.int().positive().nullable().default(null),
  /**
   * Dark factory: the scout starts a scheduled round only when fewer items than this wait to be
   * classified or for an agent. 0 turns scheduled rounds off: only "Run scout now" starts one.
   */
  minBacklog: z.int().nonnegative().default(2),
  /** Dark factory: minutes between the scout's review rounds. */
  discoveryIntervalMin: z.int().positive().default(360),
  /**
   * Dark factory: most review areas the scout may use per round, each with its own long-lived
   * area reviewer session ("Review areas per round" in the UI).
   */
  discoveryPerRound: z.int().nonnegative().default(2),
  /** Dark factory: most issues the scout may file per round. */
  maxIssuesPerRound: z.int().positive().default(3),
  /** Dark factory: the review areas the scout may use. */
  areas: z.array(DiscoveryArea).default(DiscoveryArea.options),
  /**
   * Provider for builders (`auto`: the project/role default). One that isn't available (not
   * installed, not signed in, at its usage limit) is skipped for another available provider.
   */
  builderProvider: z.union([z.literal("auto"), ProviderId]).default("auto"),
  /** Model for builders on `builderProvider`; `null` (the default): that provider's default. */
  builderModel: z.string().min(1).nullable().default(null),
  /**
   * Provider for builders of docs items, so simple, well-scoped work can run on a cheaper model.
   * `null` (the default): the same as builders (`builderProvider` and `builderModel`). An
   * unavailable one is skipped for another available provider, as for builders.
   */
  docsBuilderProvider: ProviderId.nullable().default(null),
  /**
   * Model for docs builders on `docsBuilderProvider`; `null` (the default): that provider's
   * default. Ignored while `docsBuilderProvider` is null.
   */
  docsBuilderModel: z.string().min(1).nullable().default(null),
  /**
   * Dark factory: provider for the scout and its area reviewers, long-lived sessions that read a
   * lot of code each round. `auto` (the default): the project's provider, else the agent role's.
   * An unavailable one is skipped for another available provider, as for builders. A scout or
   * area reviewer on another provider or model than the one chosen here is replaced by a fresh
   * session at its next round.
   */
  scoutProvider: z.union([z.literal("auto"), ProviderId]).default("auto"),
  /** Model for the scout and its area reviewers on `scoutProvider`; `null`: its default. */
  scoutModel: z.string().min(1).nullable().default(null),
  /**
   * Provider for the independent reviewer. `auto` (the default): a provider other than the
   * builder's when one is available, which gives the most independent review.
   */
  reviewerProvider: z.union([z.literal("auto"), ProviderId]).default("auto"),
  /** Model for reviewers on `reviewerProvider`; `null` (the default): that provider's default. */
  reviewerModel: z.string().min(1).nullable().default(null),
  /** What a review does when its chosen provider isn't available (see `ReviewerFallback`). */
  reviewerFallback: ReviewerFallback.default("builder"),
  /** Minutes to wait for main CI after a merge before calling it done. */
  watchTimeoutMin: z.int().positive().default(120),
  /**
   * Minutes a builder or reviewer may stay idle, after it was reminded of its step (report,
   * pull request or verdict) and ended its turn again, before the item fails. An agent waiting
   * on its own background command ends its turn and is woken when the command exits, so a turn
   * end alone doesn't mean it stopped working.
   */
  idleGraceMin: z.int().positive().default(10),
  /**
   * "Learn from reviews": reviewers are asked for general lessons with their verdicts, the factory
   * keeps them (`FactoryLesson`), and builders and reviewers get them in their briefs. Off: no
   * lesson is asked for, recorded or briefed; the ones kept stay for when it is on again.
   */
  learnFromReviews: z.boolean().default(true),
  /**
   * "Approve specs before building" (software factory only): a feature stops after Analyze until
   * a person approves its spec or asks for changes, so a misunderstood request costs a short spec,
   * not a build and a review. A dark factory never waits on a person, so it skips the step. Off
   * (the default): the builder implements its spec at once. Turning it off releases the specs
   * still waiting.
   */
  specApproval: z.boolean().default(false),
  /**
   * "Spot-check share of automatic merges" (`factory-spot-checks.ts`): the percentage of automatic
   * merges set aside for a person's quick look, picked deterministically by work item. Merges of
   * work let in from an untrusted author or allowed past the size limit are always included. Null
   * (the default): the mode's share (`spotCheckShare`: 10 in a dark factory, 0 otherwise). 0 turns
   * spot-checks off. Nothing ever waits on a spot-check.
   */
  spotCheckPercent: SpotCheckPercent.nullable().default(null),
});
export type FactoryTuning = z.infer<typeof FactoryTuning>;

/**
 * A change to some tuning knobs. Unlike `FactoryTuning.partial()`, absent fields stay absent
 * (no defaults filled in), so saving one knob never resets the others.
 */
export const FactoryTuningPatch = z.object(
  Object.fromEntries(
    Object.entries(FactoryTuning.shape).map(([key, schema]) => {
      const kind = (schema as z.ZodType)._zod.def.type;
      const inner =
        kind === "default" || kind === "prefault"
          ? (schema as unknown as { unwrap(): z.ZodType }).unwrap()
          : (schema as z.ZodType);
      return [key, inner.optional()];
    }),
  ) as unknown as { [K in keyof FactoryTuning]: z.ZodOptional<z.ZodType<FactoryTuning[K]>> },
);
export type FactoryTuningPatch = z.infer<typeof FactoryTuningPatch>;

/** A discovery session of loops before 0.6 (kept so old loops still parse). */
export const DiscoveryRun = z.object({ sessionId: Id, area: DiscoveryArea, startedAt: Timestamp });
export type DiscoveryRun = z.infer<typeof DiscoveryRun>;

/**
 * A running drain (the kill switch's "Finish current work, then stop", §10.1): the work in flight
 * when it began carries on to the end of its pipeline, nothing new starts, and once every item of
 * it has finished the loop stops by itself (the project kill switch turns on). Persisted with the
 * loop, so a restart keeps draining.
 */
export const FactoryDrain = z.object({
  startedAt: Timestamp,
  /**
   * The items in flight when the drain began: building, verifying or watching, and failures the
   * loop still puts back by itself. Only these may still claim an agent; queued work waits.
   */
  itemIds: z.array(Id),
  /** When the drain gives up and stops everything at once (Stop now); null: no time limit. */
  deadline: Timestamp.nullable().default(null),
});
export type FactoryDrain = z.infer<typeof FactoryDrain>;

/** The persisted loop of one project; resumable after a restart. */
export const FactoryLoop = z.object({
  projectId: Id,
  state: FactoryLoopState,
  pausedReason: z.string().nullable(),
  consecutiveFailures: z.int().nonnegative(),
  /** Local day (`YYYY-MM-DD`) the counters below belong to. */
  day: z.string(),
  mergesToday: z.int().nonnegative(),
  /** Unused since 0.6 (the scout replaced the discovery sessions). */
  discovery: z.array(DiscoveryRun).default([]),
  /** Unused since 0.6. */
  nextArea: z.int().nonnegative().default(0),
  /** Unused since 0.6 (see `scout.lastRoundAt`). */
  lastDiscoveryAt: Timestamp.nullable().default(null),
  /** The dark factory's scout. */
  scout: ScoutState.prefault({}),
  /** Day of the last daily digest. */
  lastDigestDay: z.string().nullable(),
  /** Issues opened before this are not picked up automatically. */
  enabledAt: Timestamp.nullable(),
  /** Main-branch commits whose failed checks already became items. */
  seenFailedShas: z.array(z.string()).default([]),
  /**
   * Why fast merges are held (`MergePolicy`): CI on the default branch went red, on its head or
   * after a factory merge. Until CI on the default branch's head is green again, every queued
   * PR that is behind takes the strict path. Null when fast merges may go ahead.
   */
  fastMergeHold: z.string().nullable().default(null),
  tuning: FactoryTuning.prefault({}),
  /** The drain in progress ("Finish current work, then stop"); null when none runs. */
  drain: FactoryDrain.nullable().default(null),
  /**
   * When the one-time sweep archived the failed factory sessions that earlier versions left
   * behind after replacing them (issue #411); null until the first tick after the upgrade has
   * run it. Later failures are archived as they are replaced, or with their finished item.
   */
  failedSessionsSweptAt: Timestamp.nullable().default(null),
  /**
   * Why issues were held through CodeDen (`factory_hold_issue`), one record per issue. The
   * `FACTORY_HOLD_LABEL` on the issue is what holds it; a record is dropped once the label is gone
   * or the issue is closed. Loops saved before holds existed have none.
   */
  holds: z.array(FactoryHold).default([]),
  /**
   * The last tick that changed the loop. A tick that changes nothing else saves nothing, so
   * this can be older than the last tick (`FactoryStatus.lastTickAt` has that).
   */
  lastTickAt: Timestamp.nullable(),
  updatedAt: Timestamp,
});
export type FactoryLoop = z.infer<typeof FactoryLoop>;

/** The daily digest (inbox item + notice to the orchestrator). */
export const FactoryDigest = z.object({
  id: Id,
  projectId: Id,
  day: z.string(),
  shipped: z.array(
    z.object({ itemId: Id, title: z.string(), pr: GitHubPrRef.nullable(), reverted: z.boolean() }),
  ),
  rejected: z.array(
    z.object({ itemId: Id, title: z.string(), stage: FactoryItemStage, reason: z.string() }),
  ),
  spend: z.object({
    usd: z.number().nonnegative(),
    tokens: z.int().nonnegative(),
    budgetUsd: z.number().nullable(),
    budgetTokens: z.int().nullable(),
  }),
  waiting: z.array(
    z.object({ title: z.string(), inboxItemId: Id.nullable(), itemId: Id.nullable() }),
  ),
  /** Judgement calls factory agents made on their own during the day (dark factory). */
  decisions: z
    .array(
      z.object({
        title: z.string(),
        decision: z.string(),
        needsHuman: z.boolean(),
        inboxItemId: Id,
      }),
    )
    .default([]),
  /**
   * Failures of its own sessions the factory handled during the day: a reviewer or builder that
   * couldn't run on its provider (too old, signed out, not installed) or died, restarted
   * elsewhere. Kept here and as settled inbox items; none of them waits on the user.
   */
  handled: z
    .array(z.object({ title: z.string(), detail: z.string(), inboxItemId: Id }))
    .default([]),
  /** Spot-checks people recorded during the day and over the window, and those outstanding. */
  spotChecks: DigestSpotChecks.prefault({}),
  /** Lessons the factory learned during the day; each is listed in one digest only. */
  lessons: z.array(DigestLesson).default([]),
  /** Review follow-ups the day held for the scout, filed and dropped (#435). */
  followUps: DigestFollowUps.prefault({}),
  text: z.string(),
  createdAt: Timestamp,
  /**
   * The factory's work per epic and per cycle (FR-F8), and per initiative (FR-L13), as
   * `FactoryGroupStats`. Absent when no item has an epic, a cycle or an initiative (GitHub,
   * NFR-3); a list is empty when the tracker has none of that kind. `initiatives` is there only
   * when the tracker has initiatives (`capabilities.initiatives`); it counts this project's items
   * only.
   */
  groups: z
    .object({
      epics: z.array(FactoryGroupStats),
      cycles: z.array(FactoryGroupStats),
      initiatives: z.array(FactoryGroupStats).optional(),
    })
    .optional(),
});
export type FactoryDigest = z.infer<typeof FactoryDigest>;

/**
 * `factory_record_decision` (§10.1): in a dark factory nobody is watching, so a factory agent
 * that would have asked the user decides from the vision instead and records the call here.
 * It reaches the user's inbox and the daily digest so they can review or override it later;
 * nothing waits on it. `needsHuman` flags the few calls that are the user's to make
 * (protected areas, a missing or self-contradicting vision, anything irreversible outside the
 * code) without stopping the loop.
 */
export const FactoryDecisionRequest = z.object({
  /** What the agent would have asked. */
  question: z.string().min(1).max(2_000),
  /** What it decided. */
  decision: z.string().min(1).max(2_000),
  /** Why, grounded in the vision. */
  reasoning: z.string().min(1).max(4_000),
  needsHuman: z.boolean().default(false),
});
export type FactoryDecisionRequest = z.infer<typeof FactoryDecisionRequest>;

// ---------------------------------------------------------------- vision

/** Protected areas parsed from the vision: path globs and topics that always need a human. */
export const ProtectedAreas = z.object({
  globs: z.array(z.string()),
  topics: z.array(z.string()),
});
export type ProtectedAreas = z.infer<typeof ProtectedAreas>;

export const ParsedVision = z.object({
  goals: z.array(z.string()),
  users: z.array(z.string()),
  principles: z.array(z.string()),
  outOfScope: z.array(z.string()),
  qualityBar: z.array(z.string()),
  protectedAreas: ProtectedAreas,
});
export type ParsedVision = z.infer<typeof ParsedVision>;

/** `GET /api/projects/:id/vision`: the template when the file does not exist yet. */
export const VisionResponse = z.object({
  /**
   * The vision file in use, relative to the project root: `Project.visionPath`, or a `VISION.md`
   * at the root (`ROOT_VISION_FILE`, as named on disk) when only that one exists.
   */
  path: z.string(),
  exists: z.boolean(),
  contents: z.string(),
  parsed: ParsedVision,
  /**
   * After a save in a GitHub project: the pull request (`codeden/vision`) that commits the
   * vision, so agents' worktrees (cut from the default branch) get it once it merges.
   */
  pr: GitHubPrRef.nullable().optional(),
  /** Why the vision could not be committed to GitHub (it is still saved locally). */
  shareError: z.string().nullable().optional(),
});
export type VisionResponse = z.infer<typeof VisionResponse>;

/** `PUT /api/projects/:id/vision`. */
export const PutVisionRequest = z.object({ contents: z.string().min(1).max(200_000) });
export type PutVisionRequest = z.infer<typeof PutVisionRequest>;

// ---------------------------------------------------------------- HTTP shapes

/**
 * `PUT /api/projects/:id/autonomy`. Switching to the software or dark factory requires a GitHub
 * project, a vision file and limits with a daily budget (sent here, or already saved while in
 * a factory mode).
 */
export const SetAutonomyModeRequest = z.object({
  mode: AutonomyMode,
  limits: FactoryLimits.optional(),
  tuning: FactoryTuningPatch.optional(),
});
export type SetAutonomyModeRequest = z.infer<typeof SetAutonomyModeRequest>;
/** What a client sends; `mode` is typed as today's ids (the schema also reads the old one). */
export type SetAutonomyModeRequestInit = Omit<z.input<typeof SetAutonomyModeRequest>, "mode"> & {
  mode: AutonomyMode;
};

export const SetAutonomyModeResponse = z.object({
  projectId: Id,
  mode: AutonomyMode,
  limits: FactoryLimits,
  /** The software and dark factory are experimental. */
  experimental: z.boolean(),
});
export type SetAutonomyModeResponse = z.infer<typeof SetAutonomyModeResponse>;

/**
 * Error code of `POST /api/projects/:id/factory/scout` ("Run scout now", → `FactoryStatus`)
 * when no round can start right now (409): not a dark factory, a kill switch is on, the loop is
 * paused, a round is running or no agent slot is free. The message says which, as
 * `ScoutStatus.runNowBlockedBy` does.
 */
export const SCOUT_UNAVAILABLE = "scout_unavailable";

/**
 * How the kill switch stops a factory: `now` stops the loop and every factory session at once;
 * `drain` ("Finish current work, then stop") starts no new work, lets the work in flight finish
 * its pipeline, then stops by itself (`FactoryDrain`).
 */
export const KillSwitchMode = z.enum(["now", "drain"]);
export type KillSwitchMode = z.infer<typeof KillSwitchMode>;

/** Longest drain time limit (a week), in minutes. */
export const DRAIN_LIMIT_MAX_MIN = 7 * 24 * 60;

/** Error code of `POST /api/factory/kill-switch` with `mode: "drain"` (400): drains are per project. */
export const DRAIN_PER_PROJECT = "drain_per_project";

/**
 * Error code of `POST /api/projects/:id/kill-switch` with `mode: "drain"` when there is nothing
 * a drain could do (409): the project isn't in a factory mode, or the global kill switch is on
 * (every factory is stopped already). The message says which.
 */
export const DRAIN_UNAVAILABLE = "drain_unavailable";

/** Error code of the scout's tools while the factory drains (409): it files no new work. */
export const FACTORY_DRAINING = "draining";

/**
 * `POST /api/projects/:id/kill-switch` and `POST /api/factory/kill-switch`. `on: false` releases
 * the switch and cancels a drain (Resume). `mode` defaults to `now`, as before it existed; the
 * global switch only stops now.
 */
export const KillSwitchRequest = z.object({
  on: z.boolean(),
  mode: KillSwitchMode.default("now"),
  /**
   * With `mode: "drain"`: after this many minutes the drain falls back to Stop now. Null or
   * absent: no time limit.
   */
  drainLimitMin: z.int().positive().max(DRAIN_LIMIT_MAX_MIN).nullable().optional(),
});
export type KillSwitchRequest = z.infer<typeof KillSwitchRequest>;
/** What a client sends (`mode` may be left out). */
export type KillSwitchRequestInit = z.input<typeof KillSwitchRequest>;

export const KillSwitchResponse = z.object({
  /** Whether the switch is on now (a drain turns it on only once it has finished). */
  on: z.boolean(),
  /** Sessions stopped by turning the switch on (the scout's while a drain begins). */
  stoppedSessions: z.array(Id),
  /** A drain is running: the work in flight finishes, then the loop stops. */
  draining: z.boolean().default(false),
  /** Items of the drain still in flight. */
  inFlight: z.int().nonnegative().default(0),
});
export type KillSwitchResponse = z.infer<typeof KillSwitchResponse>;

/** A running drain as the factory panel, the Factory view and the PM see it. */
export const FactoryDrainStatus = z.object({
  since: Timestamp,
  /** Items of the drain still in flight ("Draining: N items in flight"). */
  inFlight: z.int().nonnegative(),
  /** Items that were in flight when the drain began. */
  total: z.int().nonnegative(),
  /** When it falls back to Stop now; null: no time limit. */
  deadline: Timestamp.nullable(),
});
export type FactoryDrainStatus = z.infer<typeof FactoryDrainStatus>;

/** "Draining: 2 items in flight". */
export function drainText(inFlight: number): string {
  return `Draining: ${inFlight} item${inFlight === 1 ? "" : "s"} in flight`;
}

/** A work item as the factory panel and its pipeline diagram show it. */
export const FactoryWorkItem = z.object({
  id: Id,
  title: z.string(),
  workKey: z.string(),
  issue: GitHubIssueRef.nullable(),
  pr: GitHubPrRef.nullable(),
  score: z.number().nullable(),
  /** The builder session. */
  sessionId: Id.nullable(),
  /** The independent reviewer's session, once there is one. */
  reviewerSessionId: Id.nullable().default(null),
  /** The session working on it right now (the reviewer while reviewing), for the diagram. */
  activeSessionId: Id.nullable().default(null),
  stage: FactoryItemStage,
  step: PipelineStep.default("intake"),
  type: WorkType.nullable().default(null),
  trust: WorkTrust.default("trusted"),
  author: z.string().nullable().default(null),
  source: FactoryItemSource,
  /** Where its spec is in a person's approval (`FactoryItem.specApproval`); null when none. */
  specApproval: SpecApprovalState.nullable().default(null),
  /** Revise rounds so far. */
  attempts: z.int().nonnegative().default(0),
  reason: z.string().nullable(),
  note: z.string().nullable(),
  /**
   * Why the lifecycle scheduler holds this queued item back (`FactoryItem.ineligible`, FR-F2),
   * for the board's "waiting on CDEN-7" / "next cycle". Absent when it is eligible, once it
   * starts, and on GitHub projects (NFR-3).
   */
  ineligible: z.array(LeafIneligibleReason).optional(),
  /**
   * The key of its issue's parent (`CDEN-6`), for the card (FR-F8). Absent when the issue has no
   * parent, and on trackers whose issues don't nest (GitHub, NFR-3).
   */
  parentKey: z.string().min(1).optional(),
  /** Its epic, the parent issue (key and title), for the board's swimlanes; absent as `parentKey`. */
  epic: FactoryGroupRef.optional(),
  /** Its issue's cycle, for the board's swimlanes; absent without one (GitHub, NFR-3). */
  cycle: FactoryGroupRef.optional(),
  /**
   * Its issue's initiative (FR-L13), for the board's swimlanes: `id` is `initiativeKey` (the
   * tracker's id) and `name` its latest title. Absent without one, and on trackers without initiatives (GitHub, NFR-3).
   */
  initiative: FactoryGroupRef.optional(),
  /** Why it failed, for items that did (see `FactoryFailureKind`). */
  failureKind: FactoryFailureKind.nullable().default(null),
  /** When it entered its current pipeline step; null when unknown (use `updatedAt`). */
  stepSince: Timestamp.nullable().default(null),
  mergedAt: Timestamp.nullable().default(null),
  finishedAt: Timestamp.nullable().default(null),
  /**
   * The open pull request the factory still owns for it: its own, or, while a rebuild has no PR
   * of its own yet (or failed without one), the PR the rebuild replaces. Null when it owns none.
   * Unlike `FactoryStatus.pullRequests`, never cut short.
   */
  ownedPr: GitHubPrRef.nullable().default(null),
  /**
   * It failed for a reason outside its code and the loop still puts it back by itself, so it
   * doesn't need a person (`factoryNeed`).
   */
  recovering: z.boolean().default(false),
  /**
   * Its merge checks so far: passed (passed or skipped), failed and all recorded; null before
   * any ran.
   */
  checks: z
    .object({
      passed: z.int().nonnegative(),
      failed: z.int().nonnegative(),
      total: z.int().nonnegative(),
    })
    .nullable()
    .default(null),
  /** What it cost so far (all its sessions, all time); null when not computed. */
  cost: FactoryItemCost.nullable().default(null),
  updatedAt: Timestamp,
});
export type FactoryWorkItem = z.infer<typeof FactoryWorkItem>;

/**
 * Throughput figures of the Factory view's stats strip, counted over the project's items by the
 * server's local day (the same day the merge counter and the budget use).
 */
export const FactoryStats = z.object({
  /** Factory items merged today, by CodeDen or by a person on GitHub. */
  mergedToday: z.int().nonnegative().default(0),
  /** Items that failed today. */
  failedToday: z.int().nonnegative().default(0),
  /** Items whose merge was reverted today. */
  revertedToday: z.int().nonnegative().default(0),
  /**
   * Median time from the factory taking the issue in (`createdAt`) to its merge, over the items
   * merged in the last 7 days, in milliseconds; null when none merged.
   */
  medianMergeMs7d: z.number().nonnegative().nullable().default(null),
  /** How many merges the median is over. */
  merged7d: z.int().nonnegative().default(0),
  /** Merges in the last 7 days that went in on their own CI while behind (`mergePath: fast`). */
  fastMerges7d: z.int().nonnegative().default(0),
  /** Merges in the last 7 days the queue re-tested against the default branch first. */
  retestedMerges7d: z.int().nonnegative().default(0),
  /** Fast merges reverted in the last 7 days (CI on the default branch failed after them). */
  fastReverts7d: z.int().nonnegative().default(0),
});
export type FactoryStats = z.infer<typeof FactoryStats>;

/** Merge-check results of one item with a PR. */
export const FactoryMergeChecks = z.object({
  itemId: Id,
  prNumber: z.int().positive(),
  title: z.string(),
  checks: z.array(MergeCheck),
  reviewerProvider: ProviderId.nullable(),
  reviewerNote: z.string().nullable(),
  verdict: ReviewVerdict.shape.verdict.nullable(),
});
export type FactoryMergeChecks = z.infer<typeof FactoryMergeChecks>;

/**
 * The work-in-progress limit right now (`FactoryTuning.maxOpenPrs`): while `holding`, the
 * factory finishes open work ("Finishing open work (N of M PRs open)") instead of starting more.
 */
export const FactoryWip = z.object({
  /**
   * Open, unmerged factory PRs the loop is still taking to a merge: those of work in the queue
   * (a rebuild), building or verifying, or back by itself after a failure outside its code. Not
   * those of failed or escalated work waiting for a person, nor those of work waiting for its
   * provider (see `waitingOnProvider`).
   */
  openPrs: z.int().nonnegative().default(0),
  /** The limit in force: `maxOpenPrs`, or the agent limit when that is unset. */
  limit: z.int().positive().default(2),
  /** At or above the limit: no new build starts from the queue and the scout files nothing. */
  holding: z.boolean().default(false),
  /**
   * Open PRs of work that failed for a reason outside its code and can only go back once its
   * builder's provider can take work again (signed out, at its usage limit, not installed).
   * They don't count in `openPrs`, so a provider being out never stops new work.
   */
  waitingOnProvider: z.int().nonnegative().default(0),
  /**
   * Why open work sits outside the limit, in words, e.g. "1 PR waits on Codex (not signed in)
   * and doesn't count"; null when nothing waits on a provider.
   */
  note: z.string().nullable().default(null),
});
export type FactoryWip = z.infer<typeof FactoryWip>;

/**
 * What a project lacks to run the software or dark factory (FR-A3): a GitHub code host
 * (`code_host`) or an issue tracker of any kind (`tracker`). Switching to a factory mode without
 * one fails with 409 and the code `code_host_required` or `tracker_required`, in that order.
 */
export const FactoryNeed = z.enum(["code_host", "tracker"]);
export type FactoryNeed = z.infer<typeof FactoryNeed>;

/** `GET /api/projects/:id/factory`: everything the factory panel shows. */
export const FactoryStatus = z.object({
  projectId: Id,
  mode: AutonomyMode,
  experimental: z.boolean(),
  loopState: FactoryLoopState,
  pausedReason: z.string().nullable(),
  /** The project's switch; `globalKillSwitch` stops every project. */
  killSwitch: z.boolean(),
  globalKillSwitch: z.boolean(),
  /**
   * The drain in progress ("Finish current work, then stop"); null when none runs. `loopState` is
   * `draining` meanwhile, unless the loop is paused.
   */
  drain: FactoryDrainStatus.nullable().default(null),
  limits: FactoryLimits,
  tuning: FactoryTuning,
  spendToday: z.object({ tokens: z.int().nonnegative(), usd: z.number().nonnegative() }),
  mergesToday: z.int().nonnegative(),
  /** Today's merges, failures and reverts and the 7-day median time to merge. */
  stats: FactoryStats.prefault({}),
  consecutiveFailures: z.int().nonnegative(),
  activeSessions: z.int().nonnegative(),
  /** The work-in-progress limit and how close the factory is to it. */
  wip: FactoryWip.prefault({}),
  /** Waiting: being classified (`candidate`) or for a free agent (`backlog`). */
  backlog: z.array(FactoryWorkItem),
  inProgress: z.array(FactoryWorkItem),
  mergeChecks: z.array(FactoryMergeChecks),
  /**
   * The pull requests the factory owns: the merge queue first, in the order they merge, then
   * the rest (being checked, rebased, rebuilt, waiting for you) and today's merges.
   */
  pullRequests: z.array(FactoryPrEntry).default([]),
  /** Merged, reverted, failed, rejected and escalated items, newest first (the latest 30). */
  recent: z.array(FactoryWorkItem),
  /**
   * Finished items the Factory view keeps showing, however many newer results `recent` holds:
   * every escalated item, failed items that failed in the last 24 hours or still own an open
   * pull request, and items merged today.
   */
  viewRecent: z.array(FactoryWorkItem).default([]),
  /** Issues by untrusted authors, newest first; nothing runs on them until let in. */
  ignored: z.array(FactoryWorkItem).default([]),
  /**
   * Issues held out of the loop by the `FACTORY_HOLD_LABEL`, with why: those intake hasn't taken
   * in and those whose item is parked in the queue (left out of `backlog`). Oldest issue first.
   */
  held: z.array(FactoryHeldIssue).default([]),
  /**
   * The account CodeDen writes as in the project's issue tracker (always trusted); null when
   * unknown. Named for GitHub, the first tracker.
   */
  githubLogin: z.string().nullable().default(null),
  /** The dark factory's scout; null in the software factory. */
  scout: ScoutStatus.nullable().default(null),
  visionExists: z.boolean(),
  /**
   * What the project lacks to run the software or dark factory (code host first); null when it
   * has both a GitHub code host and an issue tracker.
   */
  needs: FactoryNeed.nullable().default(null),
  /**
   * The lessons in force (not forgotten), the ones builders and reviewers get in their briefs:
   * the newest `LESSONS_IN_BRIEF`, last recorded first.
   */
  lessons: z.array(FactoryLesson).default([]),
  /** Spot-checks of automatic merges: the share in force, the figures and the lists. */
  spotChecks: FactorySpotChecks.prefault({}),
  lastDigest: FactoryDigest.nullable(),
  /**
   * When the loop last ticked (the panel's "last check"), changed or not. After a server
   * restart, the last tick that changed the loop until the first tick runs.
   */
  lastTickAt: Timestamp.nullable(),
});
export type FactoryStatus = z.infer<typeof FactoryStatus>;

/** `GET /api/projects/:id/factory/items/:itemId`. */
export const FactoryItemResponse = z.object({
  item: FactoryItem,
  /** What the item cost so far (all its sessions, all time); null when not computed. */
  cost: FactoryItemCost.nullable().default(null),
});
export type FactoryItemResponse = z.infer<typeof FactoryItemResponse>;

/**
 * `POST /api/projects/:id/factory/items/:itemId/spot-check` and `.../spot-check/file-issue`: the
 * item with what was recorded. The verdict is recorded before the follow-up issue is filed, so
 * `issueError` says why GitHub didn't take the issue ("File issue" tries again); null otherwise.
 */
export const FactorySpotCheckResponse = z.object({
  item: FactoryItem,
  issueError: z.string().nullable().default(null),
});
export type FactorySpotCheckResponse = z.infer<typeof FactorySpotCheckResponse>;

/**
 * `factory_allow_large_change`: the PM lets an item that failed only the size check merge
 * after all, because the work can't be split. The item goes back to verifying.
 */
export const FactoryAllowLargeChangeRequest = z.object({
  itemId: Id,
  reason: z.string().trim().min(1).max(500),
});
export type FactoryAllowLargeChangeRequest = z.infer<typeof FactoryAllowLargeChangeRequest>;

// ---------------------------------------------------------------- events

/** Payloads of the factory's persisted events (projected into `factory_*` tables). */
export const FACTORY_EVENT_PAYLOADS = {
  "factory.loop.updated": z.object({ loop: FactoryLoop }),
  /**
   * `previousStage`: the stage the item had before this change (CDEN-139). Absent when the item
   * was just created, and in events stored before it existed.
   */
  "factory.item.updated": z.object({
    item: FactoryItem,
    previousStage: FactoryItemStage.optional(),
  }),
  "factory.digest.created": z.object({ digest: FactoryDigest }),
  /** A lesson recorded, recorded again (`times`) or forgotten (`removedAt`); an upsert. */
  "factory.lesson.updated": z.object({ lesson: FactoryLesson }),
} as const;
