import type { Project } from "@codeden/contracts";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../../../db/client";
import { itsaplanRuns } from "../../../db/schema";
import type { ItsaplanClaimedRun } from "./runner";

/**
 * What happened to a claimed run (`itsaplan_runs.status`), recorded after each step so a step
 * that fails later never redoes an earlier one (CDEN-172): `pending` until dispatched; `handed`
 * once a session or the factory has its issue (the move to started still to do); `replied` once
 * an epic got its "can't decompose" comment (the result still to report); `dispatched` once
 * a session or the factory works on its issue; `answering` while an actor works on a request whose
 * answer is the run's result; `finished` once its result was reported; `canceled` once someone
 * stopped it in itsaplan; `given_up` once its next step failed `MAX_FAILURES` times in a row
 * (CDEN-181), with the reason in `last_error`.
 */
export type RunStatus =
  | "pending"
  | "handed"
  | "replied"
  | "dispatched"
  | "answering"
  | "finished"
  | "canceled"
  | "given_up";

/** Runs with a step still to do on the next tick. */
export const OPEN: RunStatus[] = ["pending", "handed", "replied"];
/** Runs being worked on: kept leased and reported on each tick (CDEN-59). */
export const WORKING: RunStatus[] = ["dispatched", "answering"];
/** Failed tries of a run's next step in a row (about ten sync ticks) before it is given up. */
export const MAX_FAILURES = 10;
/**
 * A worked-on run whose work can't be found (no session or factory item for its issue, no turn or
 * queued message carrying its request) this long after its row last changed is finished as
 * failed, so heartbeats never keep a run nobody works on leased for ever (CDEN-198).
 */
export const LOST_AFTER_MS = 60 * 60_000;

/** Claimed runs in `status`, oldest first. */
export function runRows(db: Db, status: RunStatus[]): ItsaplanClaimedRun[] {
  return db
    .select()
    .from(itsaplanRuns)
    .where(inArray(itsaplanRuns.status, status))
    .orderBy(asc(itsaplanRuns.claimedAt), asc(itsaplanRuns.runId))
    .all();
}

/** The run's stored status now (a step may have moved it since the row was read). */
export function statusOf(db: Db, run: ItsaplanClaimedRun): string | undefined {
  return db.select({ status: itsaplanRuns.status }).from(itsaplanRuns).where(same(run)).get()
    ?.status;
}

export function updateRun(
  db: Db,
  run: ItsaplanClaimedRun,
  set: Partial<typeof itsaplanRuns.$inferInsert>,
): void {
  db.update(itsaplanRuns)
    .set({ ...set, updatedAt: new Date().toISOString() })
    .where(same(run))
    .run();
}

/** Count one more failed try of the run's next step; the count in a row. */
export function countFailure(db: Db, run: ItsaplanClaimedRun, reason: string): number {
  return (
    db
      .update(itsaplanRuns)
      .set({ failures: sql`${itsaplanRuns.failures} + 1`, lastError: reason })
      .where(same(run))
      .returning({ failures: itsaplanRuns.failures })
      .get()?.failures ?? 0
  );
}

/**
 * The run's next step worked: its count starts over. `updated_at` is left alone, so a run that
 * only heartbeats still ages toward `LOST_AFTER_MS`.
 */
export function clearFailures(db: Db, run: ItsaplanClaimedRun): void {
  db.update(itsaplanRuns).set({ failures: 0, lastError: null }).where(same(run)).run();
}

/** A project that maps the run's agent: its key reports for the run. */
export function agentProject(projects: Project[], run: ItsaplanClaimedRun): Project | undefined {
  return projects.find(
    (p) =>
      p.tracker?.kind === "itsaplan" &&
      p.tracker.baseUrl === run.baseUrl &&
      p.tracker.identity.itsaplanUserId === run.agentUserId,
  );
}

/** The agent's project mapped to the run's issue's itsaplan project, if any. */
export function issueProject(projects: Project[], run: ItsaplanClaimedRun): Project | undefined {
  const key = run.issueIdentifier ? issueOf(run.issueIdentifier)?.projectKey : undefined;
  return projects.find(
    (p) =>
      p.tracker?.kind === "itsaplan" &&
      p.tracker.baseUrl === run.baseUrl &&
      p.tracker.identity.itsaplanUserId === run.agentUserId &&
      p.tracker.projectKey === key,
  );
}

/** `KEY-42` → its project key and number. */
export function issueOf(
  identifier: string,
): { identifier: string; projectKey: string; number: number } | null {
  const m = /^(.+)-(\d+)$/.exec(identifier);
  return m?.[1] && m[2] ? { identifier, projectKey: m[1], number: Number(m[2]) } : null;
}

function same(run: ItsaplanClaimedRun) {
  return and(eq(itsaplanRuns.baseUrl, run.baseUrl), eq(itsaplanRuns.runId, run.runId));
}
