import type { FactoryItemStage, GitHubPrRef } from "@codeden/contracts";
import { and, desc, eq, gte } from "drizzle-orm";
import type { Db } from "../../../db/client";
import { factoryItems, githubPrs, sessions } from "../../../db/schema";
import type { ItsaplanClaimedRun } from "./runner";
import type { ItsaplanRunEvent, ItsaplanRunResult } from "./tracker";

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
  const item = db
    .select()
    .from(factoryItems)
    .where(eq(factoryItems.projectId, projectId))
    .all()
    .find((row) => row.item.issue?.key === key)?.item;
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
