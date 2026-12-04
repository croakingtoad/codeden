import { z } from "zod";
import { Id, Timestamp } from "./common";
import { TrackerIssueType } from "./trackers";

/**
 * Breakdown proposals (FR-L7): the children the PM proposes for an epic, or for an oversized leaf,
 * stored in CodeDen as events plus a projection (assumption A2) until approved (FR-L8). Nothing
 * here is written to the tracker.
 */

/** One proposed child issue. */
export const BreakdownChild = z.object({
  title: z.string().trim().min(1).max(256),
  body: z.string().max(60_000),
  /** Acceptance criteria, one checklist item each. */
  checklist: z.array(z.string().trim().min(1).max(1000)).max(50).default([]),
  type: TrackerIssueType.nullable().default(null),
  /** The cycle it belongs to: a `TrackerPhase.id`, or null for none. */
  phase: z.string().min(1).nullable().default(null),
  /** The siblings it waits for, by their 0-based position in the proposal (earlier ones only). */
  blockedBy: z.array(z.int().nonnegative()).max(50).default([]),
});
export type BreakdownChild = z.infer<typeof BreakdownChild>;

/**
 * The children of one proposal, in build order: each `blockedBy` names earlier siblings only, so
 * they can be built in this order and never block in a loop.
 */
export const BreakdownChildren = z
  .array(BreakdownChild)
  .min(1)
  .max(50)
  .superRefine((children, ctx) => {
    children.forEach((child, i) => {
      for (const j of child.blockedBy) {
        if (j >= i) {
          ctx.addIssue({
            code: "custom",
            path: [i, "blockedBy"],
            message: `child ${i} can wait only for an earlier sibling (a position below ${i}), not ${j}`,
          });
        }
      }
    });
  });

/** One revision of the breakdown of an issue. Revisions count from 1 per issue; none is replaced. */
export const BreakdownProposal = z.object({
  projectId: Id,
  /** Key of the issue broken down (`CDEN-12`). */
  issueKey: z.string().min(1),
  issueNumber: z.int().positive(),
  revision: z.int().positive(),
  children: BreakdownChildren,
  proposedAt: Timestamp,
  /**
   * The approved revision this one adds to (CDEN-250): its children are new ones only, created
   * under the issue next to those already created. Null for the breakdown itself.
   */
  extendsRevision: z.int().positive().nullable().default(null),
});
export type BreakdownProposal = z.infer<typeof BreakdownProposal>;

/**
 * Where a revision stands (FR-L8). A revision without a decision waits in the inbox.
 * - `approved`: its children are created in the tracker (`createdKeys` fills as they are).
 * - `changes_requested`: the PM was asked to revise it, with the person's `feedback`.
 * - `editing`: the person edits the epic or its linked PRD in the tracker first.
 * - `edited`: they are done, and the PM was asked to re-propose from the edited source.
 */
export const BreakdownDecisionState = z.enum([
  "approved",
  "changes_requested",
  "editing",
  "edited",
]);
export type BreakdownDecisionState = z.infer<typeof BreakdownDecisionState>;

/** The decision on one revision. */
export const BreakdownDecision = z.object({
  state: BreakdownDecisionState,
  /** `user` from the inbox; `factory` when a dark factory approved it by itself. */
  by: z.enum(["user", "factory"]),
  at: Timestamp,
  /** What the person asked to change (`changes_requested`). */
  feedback: z.string().nullable().default(null),
  /** Keys of the children created in the tracker, in proposal order (`approved`). */
  createdKeys: z.array(z.string().min(1)).default([]),
  /**
   * Why creating the children stopped (`approved`): the tracker's error. The children not in
   * `createdKeys` were not created; `resume` creates them. Absent when it finished, and while it
   * runs (an approval a restart cut short has neither this nor every key).
   */
  applyError: z.string().min(1).nullable().optional(),
});
export type BreakdownDecision = z.infer<typeof BreakdownDecision>;

/** A revision as read back: the proposal, its decision, and whether a newer revision replaced it. */
export const BreakdownRevision = BreakdownProposal.extend({
  decision: BreakdownDecision.nullable(),
  /** A newer revision exists: this one is no longer decided on. */
  superseded: z.boolean(),
});
export type BreakdownRevision = z.infer<typeof BreakdownRevision>;

/** Longest note a person can send with "Ask for changes". */
export const BREAKDOWN_FEEDBACK_MAX = 4000;

/**
 * `POST /api/projects/:id/breakdowns/:issueKey/decision`: decide on the latest revision, the
 * one the inbox shows. `revision` is the one the person read; a decision on an older one is
 * refused (409 `breakdown_changed`).
 * - `approve`: create the children in the tracker.
 * - `request_changes`: the PM revises the proposal with `feedback` and proposes it again.
 * - `edit_in_tracker`: the person edits the epic or its PRD in the tracker first; the item waits.
 * - `edited`: after `edit_in_tracker`, the PM re-proposes from the edited source.
 * - `resume`: an approval that stopped part way (a tracker error, or a restart) creates the
 *   children it still lacks; the ones already under the epic are found and not created again.
 */
export const BreakdownDecisionRequest = z.discriminatedUnion("decision", [
  z.object({ decision: z.literal("approve"), revision: z.int().positive() }),
  z.object({
    decision: z.literal("request_changes"),
    revision: z.int().positive(),
    feedback: z.string().trim().min(1).max(BREAKDOWN_FEEDBACK_MAX),
  }),
  z.object({ decision: z.literal("edit_in_tracker"), revision: z.int().positive() }),
  z.object({ decision: z.literal("edited"), revision: z.int().positive() }),
  z.object({ decision: z.literal("resume"), revision: z.int().positive() }),
]);
export type BreakdownDecisionRequest = z.infer<typeof BreakdownDecisionRequest>;

/**
 * `GET /api/projects/:id/breakdowns/:issueKey`, and the answer to a decision: every revision of
 * the issue's breakdown, oldest first (the last one is the one to decide on).
 */
export const BreakdownResponse = z.object({
  issueKey: z.string().min(1),
  revisions: z.array(BreakdownRevision),
  /**
   * A decision on the issue's breakdown is being carried out right now (its per-issue lock is
   * held), such as an approval still creating its children (CDEN-257). An approved revision with
   * missing children is then in progress, not stopped, and can't be resumed yet.
   */
  applying: z.boolean().default(false),
});
export type BreakdownResponse = z.infer<typeof BreakdownResponse>;

/** Payloads of the breakdown events in the log (§6). */
export const BREAKDOWN_EVENT_PAYLOADS = {
  /** The PM proposed a breakdown: a new revision for the issue. */
  "breakdown.proposed": z.object({ proposal: BreakdownProposal }),
  /** A revision was decided on, or its approved children were created (FR-L8). */
  "breakdown.decided": z.object({
    projectId: Id,
    issueKey: z.string().min(1),
    revision: z.int().positive(),
    decision: BreakdownDecision,
  }),
} as const;
