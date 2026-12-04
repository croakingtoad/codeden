import {
  type BreakdownChild,
  type BreakdownDecision,
  BreakdownProposal,
  type BreakdownRevision,
  type EventEnvelope,
} from "@codeden/contracts";
import { and, asc, eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { breakdownProposals } from "../../db/schema";
import type { Tx } from "../../events/projection-db";
import type { EventStore } from "../../events/store";
import { conflict } from "../errors";

/**
 * Breakdown proposals (FR-L7, assumption A2): each proposal for an issue is a
 * `breakdown.proposed` event and a row of `breakdown_proposals`, written in one transaction.
 * Revisions count from 1 per issue; earlier ones stay readable. Nothing is written to the tracker.
 * A decision on a revision (FR-L8) is a `breakdown.decided` event, projected onto its row.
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

/** Project one `breakdown.decided` event onto its revision. */
export function applyBreakdownDecision(
  tx: Tx,
  e: Extract<EventEnvelope, { type: "breakdown.decided" }>,
): void {
  const { projectId, issueKey, revision, decision } = e.payload;
  tx.update(breakdownProposals)
    .set({ decision })
    .where(
      and(
        eq(breakdownProposals.projectId, projectId),
        eq(breakdownProposals.issueKey, issueKey),
        eq(breakdownProposals.revision, revision),
      ),
    )
    .run();
}

/** Every revision of an issue's breakdown, oldest first; all but the last are superseded. */
export function breakdownRevisions(
  db: Db,
  projectId: string,
  issueKey: string,
): BreakdownRevision[] {
  const rows = db
    .select()
    .from(breakdownProposals)
    .where(
      and(eq(breakdownProposals.projectId, projectId), eq(breakdownProposals.issueKey, issueKey)),
    )
    .orderBy(asc(breakdownProposals.revision))
    .all();
  return rows.map((row, i) => ({
    ...row,
    decision: row.decision ?? null,
    superseded: i < rows.length - 1,
  }));
}

/** Record a decision on a revision (FR-L8). */
export function decideRevision(
  store: EventStore,
  proposal: Pick<BreakdownProposal, "projectId" | "issueKey" | "revision">,
  decision: BreakdownDecision,
): void {
  const { projectId, issueKey, revision } = proposal;
  store.append([
    {
      type: "breakdown.decided",
      sessionId: null,
      payload: { projectId, issueKey, revision, decision },
    },
  ]);
}

/**
 * The revision whose children were created, or are being created (CDEN-247). An approval is
 * recorded before the first child is created, so this also covers an apply still in progress and
 * one a restart cut short. An issue's breakdown is applied at most once: once this exists, the only
 * revisions taken and decided on are extensions of it, which add new children (CDEN-250).
 */
export function appliedRevision(revisions: BreakdownRevision[]): BreakdownRevision | undefined {
  return revisions.find((r) => r.decision?.state === "approved");
}

/**
 * An approval that stopped part way: the tracker failed (`applyError`), or a restart cut it short
 * (approved, not every child recorded, no error). While an apply runs it looks the same.
 */
export function resumable(r: BreakdownRevision): boolean {
  const d = r.decision;
  return d?.state === "approved" && (!!d.applyError || d.createdKeys.length < r.children.length);
}

/** Why an issue's breakdown takes no new revision or decision, in words the PM or a person can act on. */
export function appliedMessage(applied: BreakdownRevision): string {
  const keys = applied.decision?.createdKeys ?? [];
  const created =
    keys.length > 0 ? `created ${keys.join(", ")}` : "created none of its children yet";
  const stopped = applied.decision?.applyError
    ? `, then stopped (${applied.decision.applyError}) before creating the other ${applied.children.length - keys.length}`
    : "";
  return `Revision ${applied.revision} of ${applied.issueKey}'s breakdown was approved and ${created}${stopped}: an issue's breakdown is applied once. To add children, propose only the new ones with extend; change existing children in the tracker.`;
}

/**
 * Store a new revision of an issue's breakdown and return it. The revision is read and the event
 * appended in the same synchronous step, so two proposals never share a number, and a proposal
 * after an approval is refused (409 `breakdown_applied`) in that same step. With `extend`, it is
 * taken only after an approval, as new children added to the applied breakdown (CDEN-250), and
 * not while an approved revision can still be resumed (409 `breakdown_resumable`).
 */
export function proposeBreakdown(
  deps: { db: Db; store: EventStore },
  input: {
    projectId: string;
    issueKey: string;
    issueNumber: number;
    children: BreakdownChild[];
    extend?: boolean;
  },
): BreakdownProposal {
  const { extend, ...rest } = input;
  const revisions = breakdownRevisions(deps.db, input.projectId, input.issueKey);
  const applied = appliedRevision(revisions);
  if (applied && !extend) throw conflict(appliedMessage(applied), "breakdown_applied");
  // An extension replaces the card and only the latest revision is decided on, so one taken while
  // an approval can still be resumed would leave that approval's missing children unreachable.
  const stopped = extend ? revisions.find(resumable) : undefined;
  if (stopped) {
    const keys = stopped.decision?.createdKeys ?? [];
    throw conflict(
      `Revision ${stopped.revision} of ${input.issueKey}'s breakdown was approved but only ${keys.length} of its ${stopped.children.length} children exist yet. Nothing was stored: if it stopped, resume it from its "Approval stopped part way" inbox card; if it is still being created, wait for it. Then extend.`,
      "breakdown_resumable",
    );
  }
  if (!applied && extend) {
    throw conflict(
      `${input.issueKey}'s breakdown isn't approved yet, so there is nothing to extend: propose it without extend`,
      "breakdown_not_applied",
    );
  }
  const revision = revisions.length + 1;
  const proposal = BreakdownProposal.parse({
    ...rest,
    revision,
    proposedAt: new Date().toISOString(),
    extendsRevision: applied?.revision ?? null,
  });
  deps.store.append([{ type: "breakdown.proposed", sessionId: null, payload: { proposal } }]);
  return proposal;
}
