import type { Project, RawEventEnvelope } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { factoryItems } from "../src/db/schema";
import { LOST_AFTER_MS } from "../src/services/trackers/itsaplan/run-rows";
import {
  at,
  delegate,
  endTurn,
  env,
  makeDispatch,
  pr,
  project,
  row,
  session,
  trace,
  useRunEnv,
  waitFor,
} from "./support/itsaplan-run-env";

/**
 * CDEN-59 (FR-R3): a claimed run being worked on is kept leased with heartbeats, its progress
 * (session started, PR opened, checks) goes to itsaplan as events, and its result ends it.
 */

useRunEnv();

describe("reporting a worked-on itsaplan run (CDEN-59)", () => {
  it("sends heartbeats, then session, PR and checks events, then the result with the PR link", async () => {
    const key = await delegate(30);
    expect(row(30)?.status).toBe("dispatched");

    // No session yet: kept leased, nothing to tell.
    await env.dispatch.tick();
    expect(env.fake.heartbeats).toEqual([{ runId: 30, attempt: 1 }]);
    expect(trace(30)).toEqual([]);

    session("s-30", key);
    await env.dispatch.tick();
    expect(trace(30)).toEqual(["RUN_STARTED"]);

    session("s-30", key, { pr: pr(5, "pending") });
    await env.dispatch.tick();
    session("s-30", key, { pr: pr(5, "success") });
    await env.dispatch.tick();
    expect(trace(30)).toEqual([
      "RUN_STARTED",
      "TEXT_MESSAGE_START",
      "text: Pull request opened: https://github.test/o/r/pull/5",
      "TEXT_MESSAGE_END",
      "TEXT_MESSAGE_START",
      "text: Checks passed: 2/2",
      "TEXT_MESSAGE_END",
    ]);
    expect(env.fake.runResults).toEqual([]);

    session("s-30", key, {
      status: "idle",
      result: { outcome: "success", summary: "Fixed the login redirect.", at: at() },
    });
    await env.dispatch.tick();
    expect(env.fake.runResults).toEqual([
      {
        runId: 30,
        attempt: 1,
        status: "success",
        output: "Fixed the login redirect.\n\nPull request: https://github.test/o/r/pull/5",
      },
    ]);
    expect(row(30)?.status).toBe("finished");

    const beats = env.fake.heartbeats.length;
    await env.dispatch.tick();
    expect(env.fake.heartbeats).toHaveLength(beats);
  });

  it("reports a factory item that failed as a failed result, with its reason", async () => {
    env.projects = [{ ...project(), autonomyMode: "software_factory" } as Project];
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
    env.database.db.insert(factoryItems).values(item("building", null)).run();
    await env.dispatch.tick();
    expect(trace(31)).toEqual(["RUN_STARTED"]);

    env.database.db.update(factoryItems).set(item("failed", "The build broke twice.")).run();
    await env.dispatch.tick();
    expect(env.fake.runResults).toEqual([
      expect.objectContaining({
        runId: 31,
        status: "failed",
        error: "Fix the login: failed. The build broke twice.",
      }),
    ]);
  });

  it("reports the answer to a schedule run about an issue as its result", async () => {
    const issue = env.fake.addIssue({ title: "Weekly" });
    const key = `${env.fake.projectKey}-${issue.sequenceNumber}`;
    env.fake.queueRun({ id: 32, trigger: "schedule", issueIdentifier: key });
    await env.runner.claimFor(project());
    await env.dispatch.tick();
    expect(row(32)?.status).toBe("answering");
    expect(env.sent[0]).toContain("(itsaplan run 32)");

    endTurn("pm-1", "turn-1", env.sent[0] ?? "", "Checked: still on track.");
    env.dispatch.onEvents([
      { type: "agent.turn.completed", sessionId: "pm-1", payload: { turnId: "turn-1" } },
    ] as unknown as RawEventEnvelope[]);
    await waitFor(() => env.fake.runResults.length > 0);
    expect(env.fake.runResults).toEqual([
      expect.objectContaining({ runId: 32, status: "success", output: "Checked: still on track." }),
    ]);
  });

  it("takes a mention from claim to result: the PM's turn is heartbeated, its answer is the result", async () => {
    const issue = env.fake.addIssue({ title: "Question" });
    const key = `${env.fake.projectKey}-${issue.sequenceNumber}`;
    env.fake.queueRun({ id: 36, trigger: "mention", issueIdentifier: key });
    await env.runner.claimFor(project());
    await env.dispatch.tick();
    expect(row(36)?.status).toBe("answering");
    expect(env.sent).toHaveLength(1);
    expect(env.sent[0]).toContain("answer in a comment");
    expect(env.sent[0]).toContain("(itsaplan run 36)");

    // The PM is still answering: the run is kept leased, nothing is finished.
    endTurn("pm-1", "turn-1", env.sent[0] ?? "", "", "running");
    await env.dispatch.tick();
    expect(env.fake.heartbeats).toEqual([{ runId: 36, attempt: 1 }]);
    expect(env.fake.runResults).toEqual([]);

    endTurn("pm-1", "turn-2", env.sent[0] ?? "", "Answered in a comment: it ships Friday.");
    env.dispatch.onEvents([
      { type: "agent.turn.completed", sessionId: "pm-1", payload: { turnId: "turn-2" } },
    ] as unknown as RawEventEnvelope[]);
    await waitFor(() => env.fake.runResults.length > 0);
    expect(env.fake.runResults).toEqual([
      expect.objectContaining({
        runId: 36,
        status: "success",
        output: "Answered in a comment: it ships Friday.",
      }),
    ]);
    expect(row(36)?.status).toBe("finished");
  });

  it("stops reporting a run someone stopped in itsaplan", async () => {
    await delegate(33);
    env.fake.canceledRuns.add(33);
    await env.dispatch.tick();
    expect(row(33)?.status).toBe("canceled");
    const calls = env.fake.requests.length;
    await env.dispatch.tick();
    expect(env.fake.requests).toHaveLength(calls);
  });

  it("reports nothing more for a run whose project was archived after dispatch (CDEN-203)", async () => {
    await delegate(34);
    env.projects = [{ ...project(), archivedAt: at() } as Project];
    const calls = env.fake.requests.length;
    await env.dispatch.tick();
    expect(env.fake.requests).toHaveLength(calls);
    expect(env.fake.heartbeats).toEqual([]);
    expect(row(34)?.status).toBe("dispatched");
  });

  it("loses no run while CodeDen is closed: unclaimed ones wait, a re-claimed one goes on under its new attempt", async () => {
    const waiting = env.fake.addIssue({ title: "Later" });
    const key = await delegate(34);
    session("s-34", key);
    await env.dispatch.tick();
    expect(trace(34)).toEqual(["RUN_STARTED"]);
    // CodeDen closes; a run queued meanwhile waits in itsaplan, unclaimed.
    env.fake.queueRun({
      id: 35,
      trigger: "delegation",
      issueIdentifier: `${env.fake.projectKey}-${waiting.sequenceNumber}`,
    });
    expect(env.fake.runQueue.map((r) => r.id)).toEqual([35]);

    // The lease ran out meanwhile, so itsaplan hands run 34 out again as attempt 2.
    env.fake.queueRun({ id: 34, trigger: "delegation", issueIdentifier: key, attempts: 2 });
    env.dispatch = makeDispatch();
    await env.runner.claimFor(project());
    await env.runner.claimFor(project());
    await env.dispatch.tick();
    expect(row(34)).toMatchObject({ status: "dispatched", attempts: 2 });
    expect(row(35)?.status).toBe("dispatched");
    expect(trace(34, 2)).toEqual(["RUN_STARTED"]);

    session("s-34", key, { status: "completed" });
    await env.dispatch.tick();
    expect(env.fake.runResults).toEqual([
      expect.objectContaining({ runId: 34, attempt: 2, status: "success" }),
    ]);
  });
});

describe("a run whose only mapped project is archived (CDEN-319)", () => {
  const archive = () => {
    env.projects = [{ ...project(), archivedAt: at() } as Project];
  };
  const unarchive = () => {
    env.projects = [{ ...project(), archivedAt: null } as Project];
  };
  const later = () => Date.now() + 2 * LOST_AFTER_MS;

  it("holds a pending run, past LOST_AFTER_MS, and dispatches it once the project is back", async () => {
    const logs: string[] = [];
    const started: string[] = [];
    env.dispatch = makeDispatch({
      now: later,
      log: (m) => logs.push(m),
      sessions: {
        start: async (input) => {
          started.push(input.title ?? "");
          return {};
        },
      },
    });
    const issue = env.fake.addIssue({ title: "Fix the login" });
    const key = `${env.fake.projectKey}-${issue.sequenceNumber}`;
    env.fake.queueRun({ id: 40, trigger: "delegation", issueIdentifier: key });
    await env.runner.claimFor(project());
    archive();
    const calls = env.fake.requests.length;

    await env.dispatch.tick();
    await env.dispatch.tick();
    expect(row(40)).toMatchObject({ status: "pending", failures: 0 });
    expect(started).toEqual([]);
    expect(env.fake.requests).toHaveLength(calls);
    expect(env.fake.runResults).toEqual([]);
    expect(logs.filter((m) => m.includes("run 40 (pending) is held"))).toHaveLength(1);

    unarchive();
    await env.dispatch.tick();
    expect(row(40)?.status).toBe("dispatched");
    expect(started).toEqual([`${key}: Fix the login`]);
  });

  it("holds a worked-on run without heartbeats or a lost report; once back, its missing work is lost", async () => {
    await delegate(41);
    env.dispatch = makeDispatch({ now: later });
    archive();
    const calls = env.fake.requests.length;

    await env.dispatch.tick();
    expect(row(41)).toMatchObject({ status: "dispatched", failures: 0 });
    expect(env.fake.requests).toHaveLength(calls);
    expect(env.fake.heartbeats).toEqual([]);
    expect(env.fake.runResults).toEqual([]);

    // No session was ever started for its issue: reported lost now that it can be.
    unarchive();
    await env.dispatch.tick();
    expect(env.fake.runResults).toEqual([
      expect.objectContaining({ runId: 41, attempt: 1, status: "failed" }),
    ]);
    expect(row(41)?.status).toBe("finished");
  });
});
