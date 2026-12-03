import type { RawEventEnvelope } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import {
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
 * the actor's turn ends while CodeDen is down.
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
