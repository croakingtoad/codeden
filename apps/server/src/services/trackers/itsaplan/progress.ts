import type { FactoryItemStage, GitHubPrRef, Project } from "@codeden/contracts";
import { and, desc, eq, gte, like } from "drizzle-orm";
import type { Db } from "../../../db/client";
import {
  factoryItems,
  githubPrs,
  items,
  queuedMessages,
  sessions,
  turns,
} from "../../../db/schema";
import { finalAssistantMessage } from "../../orchestration/asks";
import { issueOf, issueProject } from "./run-rows";
import type { ItsaplanClaimedRun } from "./runner";
import type { ItsaplanRunEvent, ItsaplanRunResult } from "./tracker";

/** Ties an actor's turn to the run it answers, as `askMarker` does for `ask_pm`. */
export const runMarker = (runId: number) => `(itsaplan run ${runId})`;

/**
 * The result of an answering run whose marked turn already ended (CDEN-173): the actor's final
 * message, or a failure when the turn failed or was cut off. Null while no marked turn ended, so
 * a turn missed while CodeDen was down, or a result whose report failed, is found again.
 */
export function endedAnswer(db: Db, runId: number): ItsaplanRunResult | null {
  const asked = db
    .select({ sessionId: items.sessionId, turnId: items.turnId })
    .from(items)
    .where(and(eq(items.kind, "user_message"), like(items.data, `%${runMarker(runId)}%`)))
    .orderBy(desc(items.createdAt))
    .all();
  for (const { sessionId, turnId } of asked) {
    const turn = db
      .select({ status: turns.status })
      .from(turns)
      .where(and(eq(turns.sessionId, sessionId), eq(turns.id, turnId)))
      .get();
    if (!turn || turn.status === "running") continue;
    const answer =
      finalAssistantMessage(db, sessionId, turnId) ?? "(The actor finished without an answer.)";
    return turn.status === "completed"
      ? { status: "success", output: answer }
      : { status: "failed", error: answer };
  }
  return null;
}

/**
 * Whether an answering run's request reached its actor: a turn carries its marker, or the message
 * still waits in a session's queue. False once it was lost (CodeDen stopped before queueing it,
 * or the queued message was removed), so the run can be finished instead of leased for ever.
 */
export function requestSeen(db: Db, runId: number): boolean {
  const marker = `%${runMarker(runId)}%`;
  const turn = db
    .select({ id: items.id })
    .from(items)
    .where(and(eq(items.kind, "user_message"), like(items.data, marker)))
    .get();
  if (turn) return true;
  return !!db
    .select({ id: queuedMessages.id })
    .from(queuedMessages)
    .where(like(queuedMessages.input, marker))
    .get();
}

/**
 * The worked-on status a given-up run goes back to when itsaplan hands it out again (CDEN-201):
 * `answering` when its request reached the actor, `dispatched` when a delegated issue's session or
 * factory item exists. Null when no work of its can be found, so it stays given up.
 */
export function resumedStatus(
  db: Db,
  projects: Project[],
  run: ItsaplanClaimedRun,
): "answering" | "dispatched" | null {
  if (requestSeen(db, run.runId)) return "answering";
  if (run.trigger !== "delegation" && run.trigger !== "status") return null;
  const project = issueProject(projects, run);
  return project && runWork(db, run, project.id) ? "dispatched" : null;
}

/** Where a handed-over issue's work stands, read from CodeDen's own tables (no tracker calls). */
export interface RunWork {
  /** The session working on it (the factory's builder), once there is one. */
  sessionId: string | null;
  pr: GitHubPrRef | null;
  /** The PR's checks once they settled: `success` or `failure`. */
  checks: { state: "success" | "failure"; passed: number; total: number } | null;
  /** The run's result once the work ended; null while it goes on. */
  result: ItsaplanRunResult | null;
}

const SESSION_ENDED = new Set(["completed", "failed", "stopped"]);
const SESSION_BUSY = new Set(["created", "queued", "starting", "running"]);
const FACTORY_FAILED = new Set<FactoryItemStage>([
  "ignored",
  "reverted",
  "rejected",
  "failed",
  "escalated",
]);

/**
 * The work on `run`'s issue in `projectId`: its factory item, else the latest session started
 * for the issue since the run was claimed. Null when none exists (yet).
 */
export function runWork(db: Db, run: ItsaplanClaimedRun, projectId: string): RunWork | null {
  const key = run.issueIdentifier;
  if (!key) return null;
  // An item the factory took in by itself has no key yet: match it by number (same project).
  const number = issueOf(key)?.number;
  const item = db
    .select()
    .from(factoryItems)
    .where(eq(factoryItems.projectId, projectId))
    .all()
    .find(
      ({ item: { issue } }) => !!issue && (issue.key ? issue.key === key : issue.number === number),
    )?.item;
  if (item) {
    const ended = item.stage === "merged" || FACTORY_FAILED.has(item.stage);
    const summary = `${item.title}: ${item.stage}.${item.reason ? ` ${item.reason}` : ""}`;
    return {
      sessionId: item.builderSessionId,
      pr: item.pr,
      checks: checksOf(db, projectId, item.pr),
      result: !ended
        ? null
        : item.stage === "merged"
          ? { status: "success", output: withPr(summary, item.pr) }
          : { status: "failed", error: withPr(summary, item.pr) },
    };
  }
  const session = db
    .select()
    .from(sessions)
    .where(and(eq(sessions.projectId, projectId), gte(sessions.createdAt, run.claimedAt)))
    .orderBy(desc(sessions.createdAt))
    .all()
    .find((s) => s.issue?.key === key);
  if (!session) return null;
  return {
    sessionId: session.id,
    pr: session.pr,
    checks: checksOf(db, projectId, session.pr),
    result: sessionResult(session),
  };
}

/** A session's work ended once it reported a result and stopped working, or ended. */
function sessionResult(session: typeof sessions.$inferSelect): ItsaplanRunResult | null {
  const { result, status, pr } = session;
  if (result && !SESSION_BUSY.has(status)) {
    const ok = result.outcome === "success" || result.outcome === "partial";
    return ok
      ? { status: "success", output: withPr(result.summary, pr) }
      : { status: "failed", error: withPr(result.summary, pr) };
  }
  if (!SESSION_ENDED.has(status)) return null;
  return status === "completed"
    ? { status: "success", output: withPr("The session completed.", pr) }
    : { status: "failed", error: withPr(`The session ${status} without a result.`, pr) };
}

function checksOf(db: Db, projectId: string, pr: GitHubPrRef | null): RunWork["checks"] {
  if (!pr) return null;
  const checks = db
    .select({ checks: githubPrs.checks })
    .from(githubPrs)
    .where(and(eq(githubPrs.projectId, projectId), eq(githubPrs.number, pr.number)))
    .get()?.checks;
  if (checks?.state !== "success" && checks?.state !== "failure") return null;
  return { state: checks.state, passed: checks.passed, total: checks.total };
}

function withPr(text: string, pr: GitHubPrRef | null): string {
  return pr ? `${text}\n\nPull request: ${pr.url}` : text;
}

/**
 * The run's progress as AG-UI events, in the order it happens: session started, PR opened,
 * checks settled. Each milestone only follows the one before, so the list only grows and an
 * offset into it says what itsaplan has.
 */
export function milestones(work: RunWork | null): ItsaplanRunEvent[] {
  if (!work?.sessionId) return [];
  const out: ItsaplanRunEvent[] = [{ type: "RUN_STARTED", threadId: work.sessionId }];
  if (!work.pr) return out;
  out.push(...message("pr", `Pull request opened: ${work.pr.url}`));
  if (!work.checks) return out;
  const { state, passed, total } = work.checks;
  out.push(
    ...message("checks", `Checks ${state === "success" ? "passed" : "failed"}: ${passed}/${total}`),
  );
  return out;
}

function message(messageId: string, text: string): ItsaplanRunEvent[] {
  return [
    { type: "TEXT_MESSAGE_START", messageId, role: "assistant" },
    { type: "TEXT_MESSAGE_CONTENT", messageId, delta: text },
    { type: "TEXT_MESSAGE_END", messageId },
  ];
}
