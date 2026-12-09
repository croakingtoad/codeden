import type { GithubIssue, TrackerPhase } from "@codeden/contracts";
import { asc, eq } from "drizzle-orm";
import type { Db } from "../../db/client";
import { trackerPhases } from "../../db/schema";
import type { Tx } from "../../events/projection-db";

/** The project's phases as the tracker last listed them, earliest first. */
export function listPhases(db: Db | Tx, projectId: string): TrackerPhase[] {
  return db
    .select()
    .from(trackerPhases)
    .where(eq(trackerPhases.projectId, projectId))
    .orderBy(asc(trackerPhases.startsAt), asc(trackerPhases.id))
    .all()
    .map((r) => ({ id: r.id, name: r.name, startsAt: r.startsAt, endsAt: r.endsAt }));
}

/** The project's phases by id, read only when one of `rows` names a phase. */
export function phaseMap(
  db: Db | Tx,
  projectId: string,
  rows: Array<{ phase: TrackerPhase | null }>,
): Map<string, TrackerPhase> {
  if (!rows.some((r) => r.phase)) return new Map();
  return new Map(listPhases(db, projectId).map((p) => [p.id, p]));
}

/**
 * The issue with its phase's current name and dates from `tracker_phases` (CDEN-158): the row's
 * copy is from the issue's last change, so a renamed or moved cycle would read stale. The copy
 * stands when the phase is not listed (not read yet, or no longer listed).
 */
export function withPhase(issue: GithubIssue, phases: Map<string, TrackerPhase>): GithubIssue {
  const current = issue.phase ? phases.get(issue.phase.id) : undefined;
  return current ? { ...issue, phase: current } : issue;
}
