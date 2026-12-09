import type { Project } from "@codeden/contracts";
import { and, asc, eq, inArray, sql } from "drizzle-orm";
import type { Db } from "../../../db/client";
import { itsaplanRuns } from "../../../db/schema";
import { ServiceError } from "../../errors";
import type { ItsaplanClaimedRun } from "./runner";

/**
 * What happened to a claimed run (`itsaplan_runs.status`), recorded after each step so a step
 * that fails later never redoes an earlier one (CDEN-172): `pending` until dispatched; `handed`
 * once a session or the factory has its issue (the move to started still to do); `replied` once
 * an epic got its "can't decompose" comment (the result still to report); `dispatched` once
 * a session or the factory works on its issue; `answering` while an actor works on a request whose
 * answer is the run's result; `finished` once its result was reported; `canceled` once someone
 * stopped it in itsaplan; `given_up` once its next step kept failing (CDEN-181, `GIVE_UP_AT`),
 * with the reason in `last_error`.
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
/** Permanent failures of a run's next step in a row (about ten sync ticks) before it is given up. */
export const MAX_FAILURES = 10;
/**
 * Transient failures in a row (itsaplan down, 5xx, network, 429) before a run is given up: about
 * a day of sync ticks, so an outage never gives up the runs being worked on (CDEN-201). The row's
 * `failures` counts in these units: a permanent failure weighs `GIVE_UP_AT / MAX_FAILURES`.
 */
export const GIVE_UP_AT = 1440;
/**
 * A worked-on run whose work can't be found (no session or factory item for its issue, no turn or
 * queued message carrying its request) this long after its row last changed is finished as
 * failed, so heartbeats never keep a run nobody works on leased for ever (CDEN-198).
 */
export const LOST_AFTER_MS = 60 * 60_000;

/** itsaplan errors that pass by themselves: an outage, a 5xx, the network, a rate limit. */
const TRANSIENT = new Set([
  "itsaplan_error",
  "itsaplan_unreachable",
  "itsaplan_rate_limited",
  "itsaplan_not_connected",
]);

/**
 * How much a failed step counts toward `GIVE_UP_AT`. A transient itsaplan error counts 1; anything
 * else (a 4xx such as 404/409 for a run that expired or moved on, or CodeDen's own step failing)
 * is permanent and counts a tenth of the bound.
 */
export function failureWeight(error: unknown): number {
  const transient = error instanceof ServiceError && TRANSIENT.has(error.code);
  return transient ? 1 : GIVE_UP_AT / MAX_FAILURES;
}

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

/** Count one more failed try of the run's next step (`weight` units); the total in a row. */
export function countFailure(
  db: Db,
  run: ItsaplanClaimedRun,
  reason: string,
  weight: number,
): number {
  return (
    db
      .update(itsaplanRuns)
      .set({ failures: sql`${itsaplanRuns.failures} + ${weight}`, lastError: reason })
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

/**
 * The projects that map the run's agent. An archived one maps nothing (CDEN-203): dispatching and
 * reporting share this rule, so archiving a project stops its tracker traffic.
 */
export function agentProjects(projects: Project[], run: ItsaplanClaimedRun): Project[] {
  return projects.filter(
    (p) =>
      p.archivedAt === null &&
      p.tracker?.kind === "itsaplan" &&
      p.tracker.baseUrl === run.baseUrl &&
      p.tracker.identity.itsaplanUserId === run.agentUserId,
  );
}

/** A project that maps the run's agent: its key reports for the run. */
export function agentProject(projects: Project[], run: ItsaplanClaimedRun): Project | undefined {
  return agentProjects(projects, run)[0];
}

/** The agent's project mapped to the run's issue's itsaplan project, if any. */
export function issueProject(projects: Project[], run: ItsaplanClaimedRun): Project | undefined {
  const key = run.issueIdentifier ? issueOf(run.issueIdentifier)?.projectKey : undefined;
  return agentProjects(projects, run).find(
    (p) => p.tracker?.kind === "itsaplan" && p.tracker.projectKey === key,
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
