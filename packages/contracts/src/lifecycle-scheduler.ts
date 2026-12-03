import { z } from "zod";

/**
 * The shared lifecycle scheduler (FR-L12): which leaves of a tracker with a lifecycle (hierarchy,
 * dependencies or phases) may be worked on now, in which order, and why the others may not. The
 * PM reads it in every mode; the factory picks from the same list (FR-F2, FR-F3).
 */

/** Why a leaf is not eligible (FR-F2 rules a-d). */
export const LeafIneligibleCode = z.enum([
  /** (a) Closed, or still in the backlog. */
  "closed",
  "backlog",
  /** (b) An issue blocking it is still open. */
  "blocked",
  /** (c) It belongs to a phase (cycle) that is not current, and work ahead is off. */
  "other_phase",
  /** (d) It, or an ancestor, is canceled. */
  "canceled_ancestor",
]);
export type LeafIneligibleCode = z.infer<typeof LeafIneligibleCode>;

export const LeafIneligibleReason = z.object({
  code: LeafIneligibleCode,
  /** One line for people and agents: "waiting on CDEN-7", "next cycle (Cycle 4)". */
  text: z.string(),
  /** The issues the reason names (the open blockers, the canceled ancestor). */
  keys: z.array(z.string()).default([]),
});
export type LeafIneligibleReason = z.infer<typeof LeafIneligibleReason>;

/** One leaf's verdict. `rank` orders the eligible ones (1 first); null when ineligible. */
export const LeafEligibility = z.object({
  key: z.string().min(1),
  number: z.int().positive(),
  eligible: z.boolean(),
  rank: z.int().positive().nullable(),
  reasons: z.array(LeafIneligibleReason),
});
export type LeafEligibility = z.infer<typeof LeafEligibility>;
