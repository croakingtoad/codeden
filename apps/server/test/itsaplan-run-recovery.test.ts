import type { Project, RawEventEnvelope } from "@codeden/contracts";
import { eq } from "drizzle-orm";
import { beforeEach, describe, expect, it } from "vitest";
import { factoryItems, itsaplanRuns, queuedMessages } from "../src/db/schema";
import {
  GIVE_UP_AT,
  LOST_AFTER_MS,
  MAX_FAILURES,
} from "../src/services/trackers/itsaplan/run-rows";
import {
  at,
  delegate,
  endTurn,
  env,
  makeDispatch,
  project,
  RETRY_AFTER_S,
  row,
  session,
  useRunEnv,
  waitFor,
} from "./support/itsaplan-run-env";

/**
 * CDEN-173: a run whose answer is its result is finished even when the result report fails or
 * the actor's turn ends while CodeDen is down. CDEN-181: a step that keeps failing is tried a
 * bounded number of times, then the run is given up with its reason; CDEN-201: a transient
 * itsaplan failure counts little toward that bound, and a given-up run handed out again resumes. CDEN-198: a worked-on run
 * whose work never appears is finished as failed after a while instead of heartbeated for ever.
 */

useRunEnv();

/** Queue a schedule run with no issue, claim it and hand it to the PM. */
async function schedule(id: number): Promise<string> {
  env.fake.queueRun({ id, trigger: "schedule", issueId: null, issueIdentifier: null });
  await env.runner.claimFor(project());
  await env.dispatch.tick();
  expect(row(id)?.status).toBe("answering");
  return env.sent.at(-1) ?? "";
}

const turnEnded = (sessionId: string, turnId: string) =>
  [
    { type: "agent.turn.completed", sessionId, payload: { turnId } },
  ] as unknown as RawEventEnvelope[];

describe("finishing an answering itsaplan run (CDEN-173)", () => {
  it("reports the answer on the next tick when reporting it failed", async () => {
    const text = await schedule(40);
    env.failNext.finishRun = 1;
    endTurn("pm-1", "turn-40", text, "Three issues are open.");
    env.dispatch.onEvents(turnEnded("pm-1", "turn-40"));
    await waitFor(() => false); // the failed report settles
    expect(env.fake.runResults).toEqual([]);
    expect(row(40)?.status).toBe("answering");

    await env.dispatch.tick();
    expect(env.fake.runResults).toEqual([
      expect.objectContaining({ runId: 40, status: "success", output: "Three issues are open." }),
    ]);
    expect(row(40)?.status).toBe("finished");
  });

  it("reports an answer whose turn ended while CodeDen was down, when it starts again", async () => {
    const text = await schedule(41);
    // CodeDen stops; the PM's turn ends unseen (no turn event reaches the dispatcher).
    endTurn("pm-1", "turn-41", text, "Nothing is blocked.");

    env.dispatch = makeDispatch();
    env.dispatch.start();
    await waitFor(() => env.fake.runResults.length > 0);
    expect(env.fake.runResults).toEqual([
      expect.objectContaining({ runId: 41, status: "success", output: "Nothing is blocked." }),
    ]);
    expect(row(41)?.status).toBe("finished");
  });

  it("reports a failed turn as a failed result on a tick, and waits while the turn runs", async () => {
    const text = await schedule(42);
    endTurn("pm-1", "turn-42", text, "", "running");
    await env.dispatch.tick();
    expect(env.fake.runResults).toEqual([]);
    expect(env.fake.heartbeats).toEqual([{ runId: 42, attempt: 1 }]);

    env.dispatch = makeDispatch();
    endTurn("pm-1", "turn-42b", text, "The provider failed.", "failed");
    await env.dispatch.tick();
    expect(env.fake.runResults).toEqual([
      expect.objectContaining({ runId: 42, status: "failed", error: "The provider failed." }),
    ]);
  });
});

describe("giving up an itsaplan run whose step keeps failing (CDEN-181, CDEN-201)", () => {
  async function ticks(n: number): Promise<void> {
    for (let i = 0; i < n; i++) await env.dispatch.tick();
  }
  /** What one permanent failure counts toward `GIVE_UP_AT`. */
  const PERMANENT = GIVE_UP_AT / MAX_FAILURES;

  it("never gives a worked-on run up during an itsaplan outage (5xx)", async () => {
    await delegate(50);
    env.failNext.heartbeatRun = 1_000;
    await ticks(MAX_FAILURES * 3);
    expect(row(50)).toMatchObject({ status: "dispatched", failures: MAX_FAILURES * 3 });
    expect(row(50)?.lastError).toContain("503 (heartbeatRun)");
    expect(env.fake.runResults).toEqual([]);
  });

  it("gives a run up after about a day of transient failures in a row", async () => {
    await delegate(55);
    env.database.db
      .update(itsaplanRuns)
      .set({ failures: GIVE_UP_AT - 1 })
      .where(eq(itsaplanRuns.runId, 55))
      .run();
    env.failStatus = 429;
    env.failNext.heartbeatRun = 1;
    await ticks(1);
    expect(row(55)?.status).toBe("given_up");
    expect(row(55)?.lastError).toContain("rate limit");
  });

  it("gives a worked-on run up after the bound when itsaplan answers 404, and calls it no more", async () => {
    await delegate(56);
    env.failStatus = 404;
    env.failNext.heartbeatRun = 1_000;
    await ticks(MAX_FAILURES - 1);
    expect(row(56)).toMatchObject({
      status: "dispatched",
      failures: (MAX_FAILURES - 1) * PERMANENT,
    });

    await ticks(1);
    expect(row(56)?.status).toBe("given_up");
    expect(row(56)?.lastError).toContain("gave up on this run");
    expect(row(56)?.lastError).toContain("404 (heartbeatRun)");
    expect(env.fake.runResults).toEqual([
      expect.objectContaining({ runId: 56, status: "failed", error: row(56)?.lastError }),
    ]);
    const calls = env.fake.requests.length;
    await ticks(3);
    expect(env.fake.requests).toHaveLength(calls);
  });

  it("bounds the retries of an answer's report too", async () => {
    const text = await schedule(51);
    endTurn("pm-1", "turn-51", text, "Done.");
    env.failStatus = 409;
    env.failNext.finishRun = 1_000;
    await ticks(MAX_FAILURES);
    expect(row(51)?.status).toBe("given_up");
    expect(row(51)?.lastError).toContain("409 (finishRun)");
    expect(env.fake.runResults).toEqual([]);
    await ticks(2);
    expect(env.failNext.finishRun).toBe(1_000 - MAX_FAILURES - 1); // + the one give-up report
  });

  it("counts failures in a row only: a step that succeeds again starts the count over", async () => {
    await delegate(52);
    env.failStatus = 404;
    env.failNext.heartbeatRun = MAX_FAILURES - 1;
    await ticks(MAX_FAILURES - 1);
    expect(row(52)?.failures).toBe((MAX_FAILURES - 1) * PERMANENT);
    await ticks(1);
    expect(row(52)).toMatchObject({ status: "dispatched", failures: 0, lastError: null });
  });

  it("reports a given-up run again when itsaplan hands it out again and its work goes on", async () => {
    const key = await delegate(57);
    session("s-57", key);
    env.failStatus = 409;
    env.failNext.heartbeatRun = MAX_FAILURES;
    env.failNext.finishRun = 1; // the give-up report is lost too
    await ticks(MAX_FAILURES);
    expect(row(57)?.status).toBe("given_up");

    // The lease ran out: itsaplan hands the run out again; the session finishes meanwhile.
    env.fake.queueRun({ id: 57, trigger: "delegation", issueIdentifier: key, attempts: 2 });
    await env.runner.claimFor(project());
    expect(row(57)).toMatchObject({ status: "dispatched", attempts: 2, failures: 0 });
    session("s-57", key, { status: "completed" });
    await ticks(1);
    expect(row(57)?.status).toBe("finished");
    expect(env.fake.runResults).toEqual([
      expect.objectContaining({ runId: 57, attempt: 2, status: "success" }),
    ]);
  });

  it("keeps a given-up run given up when it is handed out again with no work of its own", async () => {
    await delegate(58); // no session ever appears
    env.failStatus = 404;
    env.failNext.heartbeatRun = MAX_FAILURES;
    await ticks(MAX_FAILURES);
    expect(row(58)?.status).toBe("given_up");
    env.fake.queueRun({ id: 58, trigger: "delegation", attempts: 2 });
    await env.runner.claimFor(project());
    expect(row(58)).toMatchObject({ status: "given_up", attempts: 2 });
  });
});

describe("finishing an itsaplan run whose work never appears (CDEN-198)", () => {
  /** The run's row last changed `ms` ago. */
  function aged(runId: number, ms: number): void {
    env.database.db
      .update(itsaplanRuns)
      .set({ updatedAt: at(-ms) })
      .where(eq(itsaplanRuns.runId, runId))
      .run();
  }

  it("fails an answering run whose request never reached the actor, once it is old enough", async () => {
    await schedule(60); // the fake actor records the text but no turn or queued message carries it
    aged(60, LOST_AFTER_MS - 60_000);
    await env.dispatch.tick();
    expect(row(60)?.status).toBe("answering");
    expect(env.fake.runResults).toEqual([]);

    aged(60, LOST_AFTER_MS);
    await env.dispatch.tick();
    expect(row(60)?.status).toBe("finished");
    expect(env.fake.runResults).toEqual([
      expect.objectContaining({
        runId: 60,
        status: "failed",
        error: expect.stringContaining("CodeDen lost this run's request"),
      }),
    ]);
  });

  it("keeps an answering run whose request still waits in a session's queue", async () => {
    const text = await schedule(61);
    env.database.db
      .insert(queuedMessages)
      .values({ id: "q-61", sessionId: "pm-1", input: { text, attachments: [] }, createdAt: at() })
      .run();
    aged(61, LOST_AFTER_MS * 3);
    await env.dispatch.tick();
    expect(row(61)?.status).toBe("answering");
    expect(env.fake.runResults).toEqual([]);
  });

  it("fails a dispatched run whose session never appeared, and keeps one whose session exists", async () => {
    const lost = await delegate(62); // the fake sessions service records nothing
    const kept = await delegate(63);
    session("s-63", kept);
    aged(62, LOST_AFTER_MS);
    aged(63, LOST_AFTER_MS);
    await env.dispatch.tick();
    expect(row(62)?.status).toBe("finished");
    expect(row(63)?.status).toBe("dispatched");
    expect(env.fake.runResults).toEqual([
      expect.objectContaining({
        runId: 62,
        status: "failed",
        error: expect.stringContaining(`no session or factory item for ${lost}`),
      }),
    ]);
  });

  it("keeps a run whose factory item the factory took in by itself, with no key (CDEN-235)", async () => {
    env.projects = [{ ...project(), autonomyMode: "software_factory" } as Project];
    const key = await delegate(65);
    const number = Number(key.split("-").at(-1));
    env.database.db
      .insert(factoryItems)
      .values({
        id: "f-65",
        projectId: project().id,
        stage: "building",
        workKey: `issue:${number}`,
        item: {
          title: "Fix the login",
          stage: "building",
          reason: null,
          issue: { number, url: `https://x.test/${number}`, title: "Fix the login" },
          pr: null,
          builderSessionId: "b-65",
        } as never,
        createdAt: at(),
        updatedAt: at(),
      })
      .run();
    aged(65, LOST_AFTER_MS);
    await env.dispatch.tick();
    expect(row(65)?.status).toBe("dispatched");
    expect(env.fake.runResults).toEqual([]);
  });

  it("doesn't take a keyed factory item of another issue with the same number (CDEN-245)", async () => {
    env.projects = [{ ...project(), autonomyMode: "software_factory" } as Project];
    const key = await delegate(66);
    const number = Number(key.split("-").at(-1));
    const other = `OTHER-${number}`;
    env.database.db
      .insert(factoryItems)
      .values({
        id: "f-66",
        projectId: project().id,
        stage: "building",
        workKey: `issue:${number}`,
        item: {
          title: "Another issue",
          stage: "building",
          reason: null,
          issue: { number, url: `https://x.test/${number}`, title: "Another issue", key: other },
          pr: null,
          builderSessionId: "b-66",
        } as never,
        createdAt: at(),
        updatedAt: at(),
      })
      .run();
    aged(66, LOST_AFTER_MS);
    await env.dispatch.tick();
    expect(row(66)?.status).toBe("finished");
    expect(env.fake.runResults).toEqual([
      expect.objectContaining({
        runId: 66,
        status: "failed",
        error: expect.stringContaining(`no session or factory item for ${key}`),
      }),
    ]);
  });

  it("ages a heartbeated run even when a failed heartbeat was followed by a good one", async () => {
    await delegate(64);
    aged(64, LOST_AFTER_MS);
    const since = row(64)?.updatedAt;
    env.failNext.heartbeatRun = 1;
    env.dispatch = makeDispatch({ now: () => Date.parse(since ?? "") + LOST_AFTER_MS - 60_000 });
    await env.dispatch.tick();
    await env.dispatch.tick(); // succeeds: the failure count starts over, the age does not
    expect(row(64)).toMatchObject({ status: "dispatched", failures: 0, updatedAt: since });
    env.dispatch = makeDispatch();
    await env.dispatch.tick();
    expect(row(64)?.status).toBe("finished");
  });
});

describe("waiting out an itsaplan rate limit (CDEN-234)", () => {
  let clock = 0;
  const RESET_MS = RETRY_AFTER_S * 1000;
  beforeEach(() => {
    clock = Date.now();
    env.dispatch = makeDispatch({ now: () => clock });
    env.failStatus = 429;
  });

  it("sends no heartbeat until retry-after has passed, then sends it", async () => {
    const key = await delegate(60);
    session("s-60", key);
    env.failNext.heartbeatRun = 1;
    await env.dispatch.tick();
    expect(row(60)?.lastError).toContain("rate limit");
    const calls = env.fake.requests.length;

    clock += RESET_MS - 1000;
    await env.dispatch.tick();
    await env.dispatch.tick();
    expect(env.fake.requests).toHaveLength(calls);
    expect(env.fake.heartbeats).toEqual([]);

    clock += 2000;
    await env.dispatch.tick();
    expect(env.fake.heartbeats).toEqual([{ runId: 60, attempt: 1 }]);
    expect(row(60)).toMatchObject({ status: "dispatched", failures: 0 });
  });

  it("keeps an answer whose report was rate-limited, and reports it after the wait", async () => {
    const text = await schedule(61);
    env.failNext.finishRun = 1;
    endTurn("pm-1", "turn-61", text, "All done.");
    env.dispatch.onEvents(turnEnded("pm-1", "turn-61"));
    await waitFor(() => (row(61)?.failures ?? 0) > 0);
    const calls = env.fake.requests.length;

    await env.dispatch.tick();
    expect(env.fake.requests).toHaveLength(calls);
    expect(row(61)?.status).toBe("answering");

    clock += RESET_MS + 1000;
    await env.dispatch.tick();
    expect(env.fake.runResults).toEqual([
      expect.objectContaining({ runId: 61, status: "success", output: "All done." }),
    ]);
    expect(row(61)?.status).toBe("finished");
  });
});
