import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultSettings, type Project, type RawEventEnvelope } from "@codeden/contracts";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { factoryItems, githubPrs, items, itsaplanRuns, sessions } from "../src/db/schema";
import { MemorySecretStore } from "../src/services/secrets";
import { ItsaplanRunDispatch } from "../src/services/trackers/itsaplan/dispatch";
import { ItsaplanRunner } from "../src/services/trackers/itsaplan/runner";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanProject } from "./fakes/itsaplan";
import { removeTree } from "./support/remove-tree";

/**
 * CDEN-59 (FR-R3): a claimed run being worked on is kept leased with heartbeats, its progress
 * (session started, PR opened, checks) goes to itsaplan as events, and its result ends it. Real
 * tracker against the fake itsaplan; the work is rows in CodeDen's own tables.
 */

let dir: string;
let database: Database;
let fake: FakeItsaplan;
let tracker: ItsaplanTracker;
let projects: Project[];
let sent: string[];
let runner: ItsaplanRunner;
let dispatch: ItsaplanRunDispatch;
/** How many of the next calls of each itsaplan step throw, as a 5xx would. */
let failNext: { finishRun: number; heartbeatRun: number; runEvents: number };

function makeDispatch(): ItsaplanRunDispatch {
  const failing = (step: keyof typeof failNext) => {
    if (failNext[step] <= 0) return;
    failNext[step]--;
    throw new Error(`itsaplan answered 503 (${step})`);
  };
  return new ItsaplanRunDispatch({
    db: database.db,
    projects: () => projects,
    settings: () => defaultSettings(),
    tracker: () => ({
      runIssue: (project, number) => tracker.runIssue(project, number),
      comment: (project, ref, body) => tracker.comment(project, ref, body),
      issueUrl: (project, ref) => tracker.issueUrl(project, ref),
      finishRun: async (project, runId, result) => {
        failing("finishRun");
        return tracker.finishRun(project, runId, result);
      },
      heartbeatRun: async (project, runId, attempt) => {
        failing("heartbeatRun");
        return tracker.heartbeatRun(project, runId, attempt);
      },
      runEvents: async (project, runId, body) => {
        failing("runEvents");
        return tracker.runEvents(project, runId, body);
      },
    }),
    sessions: { start: async () => ({}) },
    factory: { queueIssue: async () => ({}) },
    statusMoves: { move: async () => "moved" as const },
    sendToRole: async (_role, _projectId, input) => {
      sent.push(input.text);
    },
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "codeden-itsaplan-progress-"));
  database = openDatabase(join(dir, "codeden.db"));
  fake = new FakeItsaplan();
  const secrets = new MemorySecretStore();
  await secrets.set("itsaplan.token", fake.key);
  tracker = new ItsaplanTracker({
    secrets,
    savedBaseUrl: () => FAKE_ITSAPLAN_URL,
    fetch: fake.fetch,
  });
  projects = [{ ...itsaplanProject(fake), archivedAt: null, autonomyMode: "manual" } as Project];
  sent = [];
  runner = new ItsaplanRunner({
    db: database.db,
    projects: () => projects,
    claim: (project) => tracker.claimRun(project),
    enabled: () => true,
  });
  failNext = { finishRun: 0, heartbeatRun: 0, runEvents: 0 };
  dispatch = makeDispatch();
});

afterEach(async () => {
  database.close();
  await removeTree(dir);
});

const project = () => projects[0] as Project;
const row = (runId: number) =>
  database.db.select().from(itsaplanRuns).where(eq(itsaplanRuns.runId, runId)).get();
const trace = (runId: number, attempt = 1) =>
  (fake.traces.get(`${runId}#${attempt}`) ?? []).map((e) =>
    e.type === "TEXT_MESSAGE_CONTENT" ? `text: ${e.delta}` : String(e.type),
  );
const at = (offsetMs = 0) => new Date(Date.now() + offsetMs).toISOString();

/** Queue a delegation of a new issue, claim it and dispatch it; returns the issue's key. */
async function delegate(id: number, extra: Record<string, unknown> = {}): Promise<string> {
  const issue = fake.addIssue({ title: "Fix the login" });
  const key = `${fake.projectKey}-${issue.sequenceNumber}`;
  fake.queueRun({ id, trigger: "delegation", issueIdentifier: key, ...extra });
  await runner.claimFor(project());
  await dispatch.tick();
  return key;
}

/** The agent session working on `key`, as the sessions service records it. */
function session(id: string, key: string, set: Partial<typeof sessions.$inferInsert> = {}) {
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
    cwd: dir,
    issue: { number: 1, url: "https://x.test/1", key, tracker: "itsaplan" as const },
    createdAt: at(1000),
    updatedAt: at(1000),
    ...set,
  };
  database.db
    .insert(sessions)
    .values(values)
    .onConflictDoUpdate({ target: sessions.id, set: values })
    .run();
}

function pr(number: number, checks: "pending" | "success" | "failure") {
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
  database.db
    .insert(githubPrs)
    .values(values)
    .onConflictDoUpdate({ target: [githubPrs.projectId, githubPrs.number], set: values })
    .run();
  return { number, url: values.url, state: "open" as const };
}

describe("reporting a worked-on itsaplan run (CDEN-59)", () => {
  it("sends heartbeats, then session, PR and checks events, then the result with the PR link", async () => {
    const key = await delegate(30);
    expect(row(30)?.status).toBe("dispatched");

    // No session yet: kept leased, nothing to tell.
    await dispatch.tick();
    expect(fake.heartbeats).toEqual([{ runId: 30, attempt: 1 }]);
    expect(trace(30)).toEqual([]);

    session("s-30", key);
    await dispatch.tick();
    expect(trace(30)).toEqual(["RUN_STARTED"]);

    session("s-30", key, { pr: pr(5, "pending") });
    await dispatch.tick();
    session("s-30", key, { pr: pr(5, "success") });
    await dispatch.tick();
    expect(trace(30)).toEqual([
      "RUN_STARTED",
      "TEXT_MESSAGE_START",
      "text: Pull request opened: https://github.test/o/r/pull/5",
      "TEXT_MESSAGE_END",
      "TEXT_MESSAGE_START",
      "text: Checks passed: 2/2",
      "TEXT_MESSAGE_END",
    ]);
    expect(fake.runResults).toEqual([]);

    session("s-30", key, {
      status: "idle",
      result: { outcome: "success", summary: "Fixed the login redirect.", at: at() },
    });
    await dispatch.tick();
    expect(fake.runResults).toEqual([
      {
        runId: 30,
        attempt: 1,
        status: "success",
        output: "Fixed the login redirect.\n\nPull request: https://github.test/o/r/pull/5",
      },
    ]);
    expect(row(30)?.status).toBe("finished");

    const beats = fake.heartbeats.length;
    await dispatch.tick();
    expect(fake.heartbeats).toHaveLength(beats);
  });

  it("reports a factory item that failed as a failed result, with its reason", async () => {
    projects = [{ ...project(), autonomyMode: "software_factory" } as Project];
    const key = await delegate(31, { trigger: "status" });
    const item = (stage: string, reason: string | null) => ({
      id: "f-31",
      projectId: project().id,
      stage,
      workKey: `issue:${key}`,
      item: {
        title: "Fix the login",
        stage,
        reason,
        issue: { number: 1, url: "https://x.test/1", key },
        pr: null,
        builderSessionId: "b-31",
      } as never,
      createdAt: at(),
      updatedAt: at(),
    });
    database.db.insert(factoryItems).values(item("building", null)).run();
    await dispatch.tick();
    expect(trace(31)).toEqual(["RUN_STARTED"]);

    database.db.update(factoryItems).set(item("failed", "The build broke twice.")).run();
    await dispatch.tick();
    expect(fake.runResults).toEqual([
      expect.objectContaining({
        runId: 31,
        status: "failed",
        error: "Fix the login: failed. The build broke twice.",
      }),
    ]);
  });

  it("reports the answer to a schedule run about an issue as its result", async () => {
    const issue = fake.addIssue({ title: "Weekly" });
    const key = `${fake.projectKey}-${issue.sequenceNumber}`;
    fake.queueRun({ id: 32, trigger: "schedule", issueIdentifier: key });
    await runner.claimFor(project());
    await dispatch.tick();
    expect(row(32)?.status).toBe("answering");
    expect(sent[0]).toContain("(itsaplan run 32)");

    endTurn("pm-1", "turn-1", sent[0] ?? "", "Checked: still on track.");
    dispatch.onEvents([
      { type: "agent.turn.completed", sessionId: "pm-1", payload: { turnId: "turn-1" } },
    ] as unknown as RawEventEnvelope[]);
    await waitFor(() => fake.runResults.length > 0);
    expect(fake.runResults).toEqual([
      expect.objectContaining({ runId: 32, status: "success", output: "Checked: still on track." }),
    ]);
  });

  it("stops reporting a run someone stopped in itsaplan", async () => {
    await delegate(33);
    fake.canceledRuns.add(33);
    await dispatch.tick();
    expect(row(33)?.status).toBe("canceled");
    const calls = fake.requests.length;
    await dispatch.tick();
    expect(fake.requests).toHaveLength(calls);
  });

  it("loses no run while CodeDen is closed: unclaimed ones wait, a re-claimed one goes on under its new attempt", async () => {
    const waiting = fake.addIssue({ title: "Later" });
    const key = await delegate(34);
    session("s-34", key);
    await dispatch.tick();
    expect(trace(34)).toEqual(["RUN_STARTED"]);
    // CodeDen closes; a run queued meanwhile waits in itsaplan, unclaimed.
    fake.queueRun({
      id: 35,
      trigger: "delegation",
      issueIdentifier: `${fake.projectKey}-${waiting.sequenceNumber}`,
    });
    expect(fake.runQueue.map((r) => r.id)).toEqual([35]);

    // The lease ran out meanwhile, so itsaplan hands run 34 out again as attempt 2.
    fake.queueRun({ id: 34, trigger: "delegation", issueIdentifier: key, attempts: 2 });
    dispatch = makeDispatch();
    await runner.claimFor(project());
    await runner.claimFor(project());
    await dispatch.tick();
    expect(row(34)).toMatchObject({ status: "dispatched", attempts: 2 });
    expect(row(35)?.status).toBe("dispatched");
    expect(trace(34, 2)).toEqual(["RUN_STARTED"]);

    session("s-34", key, { status: "completed" });
    await dispatch.tick();
    expect(fake.runResults).toEqual([
      expect.objectContaining({ runId: 34, attempt: 2, status: "success" }),
    ]);
  });
});

/** The PM's turn that carried `text` ended with `answer`. */
function endTurn(sessionId: string, turnId: string, text: string, answer: string): void {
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
  database.db
    .insert(items)
    .values([
      item(`${turnId}-u`, 1, { kind: "user_message", input: { text, attachments: [] } } as never),
      item(`${turnId}-a`, 2, { kind: "assistant_message", text: answer } as never),
    ])
    .run();
}

async function waitFor(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setImmediate(r));
}
