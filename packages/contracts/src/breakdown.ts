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
});
export type BreakdownProposal = z.infer<typeof BreakdownProposal>;

/** Payloads of the breakdown events in the log (§6). */
export const BREAKDOWN_EVENT_PAYLOADS = {
  /** The PM proposed a breakdown: a new revision for the issue. */
  "breakdown.proposed": z.object({ proposal: BreakdownProposal }),
} as const;
