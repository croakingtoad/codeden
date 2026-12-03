import { type BreakdownChild, BreakdownProposal, type EventEnvelope } from "@codeden/contracts";
import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { breakdownProposals } from "../../db/schema";
import type { Tx } from "../../events/projection-db";
import type { EventStore } from "../../events/store";

/**
 * Breakdown proposals (FR-L7, assumption A2): each proposal for an issue is a
 * `breakdown.proposed` event and a row of `breakdown_proposals`, written in one transaction.
 * Revisions count from 1 per issue; earlier ones stay readable. Nothing is written to the tracker.
 */

/** Project one `breakdown.proposed` event; a replay writes the same row again. */
export function applyBreakdownProjection(
  tx: Tx,
  e: Extract<EventEnvelope, { type: "breakdown.proposed" }>,
): void {
  const row = e.payload.proposal;
  tx.insert(breakdownProposals)
    .values(row)
    .onConflictDoUpdate({
      target: [
        breakdownProposals.projectId,
        breakdownProposals.issueKey,
        breakdownProposals.revision,
      ],
      set: row,
    })
    .run();
}

/** Every revision of an issue's breakdown, oldest first. */
export function breakdownRevisions(
  db: Db,
  projectId: string,
  issueKey: string,
): BreakdownProposal[] {
  return db
    .select()
    .from(breakdownProposals)
    .where(
      and(eq(breakdownProposals.projectId, projectId), eq(breakdownProposals.issueKey, issueKey)),
    )
    .orderBy(asc(breakdownProposals.revision))
    .all();
}

/**
 * Store a new revision of an issue's breakdown and return it. The revision is read and the event
 * appended in the same synchronous step, so two proposals never share a number.
 */
export function proposeBreakdown(
  deps: { db: Db; store: EventStore },
  input: { projectId: string; issueKey: string; issueNumber: number; children: BreakdownChild[] },
): BreakdownProposal {
  const revision = breakdownRevisions(deps.db, input.projectId, input.issueKey).length + 1;
  const proposal = BreakdownProposal.parse({
    ...input,
    revision,
    proposedAt: new Date().toISOString(),
  });
  deps.store.append([{ type: "breakdown.proposed", sessionId: null, payload: { proposal } }]);
  return proposal;
}
