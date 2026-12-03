import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultSettings, type Project } from "@codeden/contracts";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach } from "vitest";
import { type Database, openDatabase } from "../../src/db/client";
import { githubPrs, items, itsaplanRuns, sessions, turns } from "../../src/db/schema";
import { MemorySecretStore } from "../../src/services/secrets";
import { toItsaplanError } from "../../src/services/trackers/itsaplan/client";
import { ItsaplanRunDispatch } from "../../src/services/trackers/itsaplan/dispatch";
import { ItsaplanRunner } from "../../src/services/trackers/itsaplan/runner";
import { ItsaplanTracker } from "../../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../../src/services/trackers/registry";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanProject } from "../fakes/itsaplan";
import { removeTree } from "./remove-tree";

/**
 * Claimed itsaplan runs reported back (CDEN-59, 173, 181): the real tracker against the fake
 * itsaplan, a real database; the work (sessions, PRs, factory items, turns) is rows in it.
 */

/** The test's state, fresh for each test (`useRunEnv`); a new `dispatch` is CodeDen after a restart. */
export const env = {} as {
  dir: string;
  database: Database;
  fake: FakeItsaplan;
  tracker: ItsaplanTracker;
  projects: Project[];
  /** Texts sent to an actor. */
  sent: string[];
  runner: ItsaplanRunner;
  dispatch: ItsaplanRunDispatch;
  /** How many of the next calls of each itsaplan step fail, answered with `failStatus`. */
  failNext: { finishRun: number; heartbeatRun: number; runEvents: number };
  /** The HTTP status those failures answer (default 503), mapped as the client maps it. */
  failStatus: number;
};

/** The `retry-after` (seconds) of the 429s `failNext` answers when `failStatus` is 429. */
export const RETRY_AFTER_S = 120;

export function makeDispatch(
  extra: Partial<ConstructorParameters<typeof ItsaplanRunDispatch>[0]> = {},
): ItsaplanRunDispatch {
  const failing = async (step: keyof typeof env.failNext) => {
    if (env.failNext[step] <= 0) return;
    env.failNext[step]--;
    const status = env.failStatus;
    const body = JSON.stringify({ error: `answered ${status} (${step})` });
    // A 429 says when to try again, as itsaplan's rate limit does.
    const headers = status === 429 ? { "retry-after": String(RETRY_AFTER_S) } : undefined;
    throw await toItsaplanError(new Response(body, { status, headers }));
  };
  return new ItsaplanRunDispatch({
    db: env.database.db,
    projects: () => env.projects,
    settings: () => defaultSettings(),
    tracker: () => ({
      runIssue: (project, number) => env.tracker.runIssue(project, number),
      comment: (project, ref, body) => env.tracker.comment(project, ref, body),
      issueUrl: (project, ref) => env.tracker.issueUrl(project, ref),
      finishRun: async (project, runId, result) => {
        await failing("finishRun");
        return env.tracker.finishRun(project, runId, result);
      },
      heartbeatRun: async (project, runId, attempt) => {
        await failing("heartbeatRun");
        return env.tracker.heartbeatRun(project, runId, attempt);
      },
      runEvents: async (project, runId, body) => {
        await failing("runEvents");
        return env.tracker.runEvents(project, runId, body);
      },
    }),
    sessions: { start: async () => ({}) },
    factory: { queueIssue: async () => ({}) },
    statusMoves: { move: async () => "moved" as const },
    sendToRole: async (_role, _projectId, input) => {
      env.sent.push(input.text);
    },
    ...extra,
  });
}

/** A fresh database, fake itsaplan, runner and dispatcher for each test. */
export function useRunEnv(): void {
  beforeEach(async () => {
    env.dir = mkdtempSync(join(tmpdir(), "codeden-itsaplan-progress-"));
    env.database = openDatabase(join(env.dir, "codeden.db"));
    env.fake = new FakeItsaplan();
    const secrets = new MemorySecretStore();
    await secrets.set("itsaplan.token", env.fake.key);
    env.tracker = new ItsaplanTracker({
      secrets,
      savedBaseUrl: () => FAKE_ITSAPLAN_URL,
      fetch: env.fake.fetch,
    });
    env.projects = [
      { ...itsaplanProject(env.fake), archivedAt: null, autonomyMode: "manual" } as Project,
    ];
    env.sent = [];
    env.runner = new ItsaplanRunner({
      db: env.database.db,
      projects: () => env.projects,
      claim: (project) => env.tracker.claimRun(project),
      trackers: new TrackerRegistry([env.tracker]),
      enabled: () => true,
    });
    env.failNext = { finishRun: 0, heartbeatRun: 0, runEvents: 0 };
    env.failStatus = 503;
    env.dispatch = makeDispatch();
  });

  afterEach(async () => {
    env.database.close();
    await removeTree(env.dir);
  });
}

export const project = () => env.projects[0] as Project;
export const row = (runId: number) =>
  env.database.db.select().from(itsaplanRuns).where(eq(itsaplanRuns.runId, runId)).get();
export const trace = (runId: number, attempt = 1) =>
  (env.fake.traces.get(`${runId}#${attempt}`) ?? []).map((e) =>
    e.type === "TEXT_MESSAGE_CONTENT" ? `text: ${e.delta}` : String(e.type),
  );
export const at = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();

/** Queue a delegation of a new issue, claim it and dispatch it; returns the issue's key. */
export async function delegate(id: number, extra: Record<string, unknown> = {}): Promise<string> {
  const issue = env.fake.addIssue({ title: "Fix the login" });
  const key = `${env.fake.projectKey}-${issue.sequenceNumber}`;
  env.fake.queueRun({ id, trigger: "delegation", issueIdentifier: key, ...extra });
  await env.runner.claimFor(project());
  await env.dispatch.tick();
  return key;
}

/** The agent session working on `key`, as the sessions service records it. */
export function session(id: string, key: string, set: Partial<typeof sessions.$inferInsert> = {}) {
  const values = {
    id,
    projectId: project().id,
    role: "agent",
    startedBy: { kind: "user" } as never,
    purpose: key,
    workKey: `issue:${key}`,
    scope: {} as never,
    provider: "fake",
    autonomy: "auto",
    status: "running",
    cwd: env.dir,
    issue: { number: 1, url: "https://x.test/1", key, tracker: "itsaplan" as const },
    createdAt: at(1000),
    updatedAt: at(1000),
    ...set,
  };
  env.database.db
    .insert(sessions)
    .values(values)
    .onConflictDoUpdate({ target: sessions.id, set: values })
    .run();
}

export function pr(number: number, checks: "pending" | "success" | "failure") {
  const values = {
    projectId: project().id,
    number,
    title: "Fix the login",
    state: "open",
    url: `https://github.test/o/r/pull/${number}`,
    headBranch: "fix",
    baseBranch: "main",
    checks: {
      state: checks,
      total: 2,
      passed: checks === "success" ? 2 : 1,
      failed: 0,
      pending: 0,
      checks: [],
    },
    updatedAt: at(),
    syncedAt: at(),
  };
  env.database.db
    .insert(githubPrs)
    .values(values)
    .onConflictDoUpdate({ target: [githubPrs.projectId, githubPrs.number], set: values })
    .run();
  return { number, url: values.url, state: "open" as const };
}

/** The actor's turn that carried `text` ended (`status`) with `answer`, as the projections record it. */
export function endTurn(
  sessionId: string,
  turnId: string,
  text: string,
  answer: string,
  status: "completed" | "failed" | "running" = "completed",
): void {
  env.database.db
    .insert(turns)
    .values({ sessionId, id: turnId, threadId: "t", status, startedAt: at(), completedAt: at() })
    .run();
  const item = (id: string, position: number, data: { kind: string }) => ({
    sessionId,
    id,
    threadId: "t",
    turnId,
    position,
    kind: data.kind,
    status: "completed",
    data: data as never,
    createdAt: at(),
    updatedAt: at(),
  });
  env.database.db
    .insert(items)
    .values([
      item(`${turnId}-u`, 1, { kind: "user_message", input: { text, attachments: [] } } as never),
      item(`${turnId}-a`, 2, { kind: "assistant_message", text: answer } as never),
    ])
    .run();
}

export async function waitFor(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setImmediate(r));
}
