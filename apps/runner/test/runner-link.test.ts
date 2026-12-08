import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
  encodeLinkFrame,
  LinkFrameDecoder,
  RUNNER_PROTOCOL_VERSION,
  RunnerLinkExit,
  type RunnerLock,
  type ServerToRunnerMessage,
} from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { type RunningRunner, startRunner } from "../src";
import { runRunnerLink } from "../src/link/runner-link";
import { removeDir, tempDir } from "./helpers";

/**
 * `codeden runner-link` (`docs/remote-runners.md` §6) run in this process over in-memory
 * pipes: exit codes, stdout carrying only protocol frames, and logs that never show the token.
 */

const homes: string[] = [];
let runner: RunningRunner | undefined;

afterEach(async () => {
  await runner?.close();
  runner = undefined;
  for (const home of homes.splice(0)) removeDir(home);
});

function newHome(): string {
  const home = tempDir("codeden-link-");
  homes.push(home);
  return home;
}

/** Run the link against `home` with piped stdio; collects everything it writes. */
function link(home: string, signal?: AbortSignal) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out: Buffer[] = [];
  let log = "";
  const received: unknown[] = [];
  const decoder = new LinkFrameDecoder();
  stdout.on("data", (chunk: Buffer) => {
    out.push(chunk);
    received.push(...decoder.push(chunk));
  });
  stderr.on("data", (chunk: Buffer) => {
    log += chunk.toString();
  });
  const exit = runRunnerLink({ home, stdin, stdout, stderr, signal });
  return {
    exit,
    send: (message: ServerToRunnerMessage) => stdin.write(encodeLinkFrame(message)),
    raw: (text: string) => stdin.write(text),
    end: () => stdin.end(),
    received,
    stdout: () => Buffer.concat(out).toString("utf8"),
    log: () => log,
  };
}

describe("runner-link", () => {
  it("exits 4 when the runner refuses the token, without logging it", async () => {
    const live = newHome();
    runner = await startRunner({ home: live, enableFakeProvider: true });
    // A lock that points at the live runner with the wrong token.
    const home = newHome();
    const wrong = "0".repeat(64);
    writeLock(home, runner.port, wrong);
    const l = link(home);
    expect(await l.exit).toBe(RunnerLinkExit.rejected);
    expect(l.stdout()).toBe("");
    expect(l.log()).toContain("refused");
    expect(l.log()).not.toContain(wrong);
  });
});

/** A lock file in `home` pointing at `port` with `token`, owned by this (live) process. */
function writeLock(home: string, port: number, token: string): void {
  const lock: RunnerLock = {
    pid: process.pid,
    port,
    token,
    version: "test",
    protocolVersion: RUNNER_PROTOCOL_VERSION,
    runnerId: "someone-else",
    startedAt: new Date().toISOString(),
    providers: [],
  };
  mkdirSync(join(home, "runner"), { recursive: true });
  writeFileSync(join(home, "runner", "runner.json"), JSON.stringify(lock));
}
