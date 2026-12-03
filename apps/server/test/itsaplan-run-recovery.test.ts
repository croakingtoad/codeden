import type { RawEventEnvelope } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { MAX_FAILURES } from "../src/services/trackers/itsaplan/run-rows";
import {
  delegate,
  endTurn,
  env,
  makeDispatch,
  project,
  row,
  useRunEnv,
  waitFor,
} from "./support/itsaplan-run-env";

/**
 * CDEN-173: a run whose answer is its result is finished even when the result report fails or
 * the actor's turn ends while CodeDen is down. CDEN-181: a step that keeps failing is tried a
 * bounded number of times, then the run is given up with its reason.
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

describe("giving up an itsaplan run whose step keeps failing (CDEN-181)", () => {
  async function ticks(n: number): Promise<void> {
    for (let i = 0; i < n; i++) await env.dispatch.tick();
  }

  it("gives a worked-on run up after the bound, tells itsaplan why, and calls it no more", async () => {
    await delegate(50);
    env.failNext.heartbeatRun = 1_000;
    await ticks(MAX_FAILURES - 1);
    expect(row(50)).toMatchObject({ status: "dispatched", failures: MAX_FAILURES - 1 });

    await ticks(1);
    expect(row(50)?.status).toBe("given_up");
    expect(row(50)?.lastError).toContain(`gave up on this run after ${MAX_FAILURES} failed tries`);
    expect(row(50)?.lastError).toContain("503 (heartbeatRun)");
    expect(env.fake.runResults).toEqual([
      expect.objectContaining({ runId: 50, status: "failed", error: row(50)?.lastError }),
    ]);
    const calls = env.fake.requests.length;
    await ticks(3);
    expect(env.fake.requests).toHaveLength(calls);
  });

  it("bounds the retries of an answer's report too", async () => {
    const text = await schedule(51);
    endTurn("pm-1", "turn-51", text, "Done.");
    env.failNext.finishRun = 1_000;
    await ticks(MAX_FAILURES);
    expect(row(51)?.status).toBe("given_up");
    expect(row(51)?.lastError).toContain("503 (finishRun)");
    expect(env.fake.runResults).toEqual([]);
    await ticks(2);
    expect(env.failNext.finishRun).toBe(1_000 - MAX_FAILURES - 1); // + the one give-up report
  });

  it("counts failures in a row only: a step that succeeds again starts the count over", async () => {
    await delegate(52);
    env.failNext.heartbeatRun = MAX_FAILURES - 1;
    await ticks(MAX_FAILURES - 1);
    expect(row(52)?.failures).toBe(MAX_FAILURES - 1);
    await ticks(1);
    expect(row(52)).toMatchObject({ status: "dispatched", failures: 0, lastError: null });
  });
});
