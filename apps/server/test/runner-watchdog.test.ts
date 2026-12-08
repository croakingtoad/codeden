import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import { RunnerClient } from "../src/runner/client";
import { RunnerWatchdog, type RunnerWatchdogOptions } from "../src/runner/watchdog";
import { type FakeRunner, startFakeRunner } from "./support/fake-runner";
import { waitUntil } from "./support/harness";
import { removeTree } from "./support/remove-tree";

/**
 * A runner can stop answering while its connection stays open (#703): then every command timed
 * out for hours, sessions stayed `running` and nothing recovered. The watchdog's bookkeeping on a
 * fake clock, then the client against a scripted runner that goes silent or hangs its commands.
 */

const OPTS: RunnerWatchdogOptions = {
  pingEveryMs: 15_000,
  silentAfterMs: 90_000,
  stuckAfterMs: 300_000,
  stuckTimeouts: 3,
};

function watchdogAt(start = 1_000_000) {
  let now = start;
  const watchdog = new RunnerWatchdog(OPTS, () => now);
  return {
    watchdog,
    /** Move the clock on; each `ping` interval runs the check and pings, as the client does. */
    pass: (ms: number, opts: { answered?: boolean } = {}) => {
      const verdicts: (string | null)[] = [];
      for (let t = 0; t < ms; t += OPTS.pingEveryMs) {
        now += OPTS.pingEveryMs;
        verdicts.push(watchdog.check());
        watchdog.pinged();
        if (opts.answered) watchdog.heard();
      }
      return verdicts.filter(Boolean);
    },
    jump: (ms: number) => {
      now += ms;
    },
  };
}

describe("RunnerWatchdog", () => {
  it("finds a runner silent once a ping went unanswered for the limit, never before", () => {
    const { pass } = watchdogAt();
    expect(pass(10 * 60_000, { answered: true })).toEqual([]);
    expect(pass(OPTS.silentAfterMs)).toEqual([]);
    expect(pass(OPTS.pingEveryMs)).toEqual(["silent"]);
  });

  it("starts over after the computer slept instead of calling the runner silent", () => {
    const { watchdog, pass, jump } = watchdogAt();
    pass(OPTS.pingEveryMs); // a ping out, then the lid closes
    jump(8 * 60 * 60_000);
    expect(watchdog.check()).toBeNull();
    expect(pass(OPTS.silentAfterMs - OPTS.pingEveryMs)).toEqual([]);
  });

  it("finds a runner stuck after timeouts in a row with nothing answered for the limit", () => {
    const { watchdog, jump } = watchdogAt();
    jump(60_000);
    expect(watchdog.timedOut()).toBeNull();
    expect(watchdog.timedOut()).toBeNull();
    // Three timeouts, but the last answer was only a minute ago.
    expect(watchdog.timedOut()).toBeNull();
    jump(OPTS.stuckAfterMs);
    expect(watchdog.timedOut()).toBe("stuck");
  });

  it("an answer clears the timeouts, and a timeout that ran late from a sleep doesn't count", () => {
    const { watchdog, jump } = watchdogAt();
    jump(OPTS.stuckAfterMs);
    watchdog.timedOut();
    watchdog.timedOut();
    watchdog.answered();
    expect(watchdog.timedOut()).toBeNull();
    expect(watchdog.timedOut()).toBeNull();
    jump(OPTS.stuckAfterMs);
    // Its deadline passed while the computer slept: everything starts over.
    expect(watchdog.timedOut(60 * 60_000)).toBeNull();
    expect(watchdog.timedOut()).toBeNull();
    expect(watchdog.timedOut()).toBeNull();
    expect(watchdog.timedOut()).toBeNull();
  });
});

let dir: string;
let database: Database;
let store: EventStore;
let runner: FakeRunner;
let client: RunnerClient | undefined;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "codeden-watchdog-"));
  database = openDatabase(join(dir, "codeden.db"));
  store = new EventStore(database.db);
  runner = await startFakeRunner(dir, "r-1");
});

afterEach(async () => {
  await client?.stop();
  client = undefined;
  await runner.close();
  database.close();
  await removeTree(dir);
});

function connect(watchdog: Partial<RunnerWatchdogOptions>, restartable: boolean): RunnerClient {
  client = new RunnerClient({
    home: dir,
    lockFile: runner.lockFile,
    db: database.db,
    store,
    // Never used: the scripted runner's lock is live and it answers `/health`.
    launch: restartable ? { command: process.execPath, args: ["-e", ""] } : null,
    watchdog,
  });
  return client;
}

/** A command the scripted runner answers with a valid (empty) result. */
const DRAIN = { name: "runner.drain", reason: "test" } as const;

const disconnects = () =>
  store
    .listAfter(0, 1_000)
    .filter((e) => e.type === "runner.disconnected")
    .map((e) => (e.payload as { reason: string }).reason);

describe("RunnerClient with a runner that stopped answering", () => {
  it("lets a silent connection go, fails what waits on it and connects again", async () => {
    const c = connect({ pingEveryMs: 50, silentAfterMs: 400 }, true);
    await c.start();
    runner.answer("silent");
    const waiting = c.request(DRAIN, 60_000).then(
      () => "answered",
      (error: Error) => error.message,
    );
    expect(await waiting).toBe("Runner stopped answering");
    expect(disconnects()).toEqual([expect.stringContaining("The runner stopped answering")]);
    expect(c.status.lastError).toContain("stopped answering");
    expect(runner.commands).not.toContain("runner.shutdown");

    runner.answer("normal");
    await waitUntil(() => c.status.state === "connected" && runner.hellos() === 2);
    await expect(c.request(DRAIN, 10_000)).resolves.toBeDefined();
  });

  it("asks a runner whose commands all time out to restart, then connects again", async () => {
    const c = connect({ stuckAfterMs: 200, stuckTimeouts: 2, silentAfterMs: 60_000 }, true);
    await c.start();
    runner.answer("stuck");
    for (let i = 0; i < 2; i++) {
      await c.request(DRAIN, 150).catch(() => undefined);
    }
    await waitUntil(() => runner.commands.includes("runner.shutdown"));
    expect(disconnects()).toEqual([expect.stringContaining("kept timing out")]);
    // The scripted runner "restarted" when asked: the client is back and answered.
    await waitUntil(() => c.status.state === "connected" && runner.hellos() === 2);
    await expect(c.request(DRAIN, 10_000)).resolves.toBeDefined();
  });

  it("only reconnects to a stuck runner it cannot start again itself", async () => {
    const c = connect({ stuckAfterMs: 200, stuckTimeouts: 2, silentAfterMs: 60_000 }, false);
    await c.start();
    runner.answer("stuck");
    for (let i = 0; i < 2; i++) {
      await c.request(DRAIN, 150).catch(() => undefined);
    }
    await waitUntil(() => runner.hellos() === 2);
    expect(runner.commands).not.toContain("runner.shutdown");
  });
});
