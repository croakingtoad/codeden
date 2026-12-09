import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultSettings, type Project } from "@codeden/contracts";
import { asc, eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { itsaplanRuns } from "../src/db/schema";
import { EventStore } from "../src/events/store";
import { MemorySecretStore } from "../src/services/secrets";
import { GithubIssuesTracker } from "../src/services/trackers/github/tracker";
import { ItsaplanConnection } from "../src/services/trackers/itsaplan/connection";
import { ItsaplanRunner } from "../src/services/trackers/itsaplan/runner";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { TrackerSync } from "../src/services/trackers/sync";
import { TestTracker } from "../src/services/trackers/testing/test-tracker";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanProject } from "./fakes/itsaplan";
import { removeTree } from "./support/remove-tree";

/**
 * CDEN-57 (FR-R1): the runner claim loop. One `POST /agent-runs/claim` per mapped agent per
 * interval, a 409 (endpoint URL) stops claiming until settings change and shows in settings,
 * and claimed runs survive a restart and are stored once however often they are handed out.
 */

const INTERVAL = 60_000;
let dir: string;
let database: Database;
let fake: FakeItsaplan;
let tracker: ItsaplanTracker;
let trackers: TrackerRegistry;
let projects: Project[];
let clock: number;
const logs: string[] = [];

function runnerOn(db: Database): ItsaplanRunner {
  return new ItsaplanRunner({
    db: db.db,
    projects: () => projects,
    trackers,
    claim: (project) => tracker.claimRun(project),
    enabled: () => true,
    intervalMs: INTERVAL,
    now: () => clock,
    log: (m) => logs.push(m),
  });
}

/** The stored runs dispatch has not taken yet, oldest first. */
const pending = () =>
  database.db
    .select()
    .from(itsaplanRuns)
    .where(eq(itsaplanRuns.status, "pending"))
    .orderBy(asc(itsaplanRuns.claimedAt), asc(itsaplanRuns.runId))
    .all();

const claims = () => fake.requests.filter((r) => r === "POST /agent-runs/claim").length;

/** A tick, then let its claims answer (the fake answers in-process). */
async function tick(runner: ItsaplanRunner): Promise<void> {
  runner.tick();
  await new Promise((resolve) => setImmediate(resolve));
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "codeden-itsaplan-runner-"));
  database = openDatabase(join(dir, "codeden.db"));
  fake = new FakeItsaplan();
  const secrets = new MemorySecretStore();
  await secrets.set("itsaplan.token", fake.key);
  tracker = new ItsaplanTracker({
    secrets,
    savedBaseUrl: () => FAKE_ITSAPLAN_URL,
    fetch: fake.fetch,
  });
  // The registry the server builds: claims follow `capabilities.runnerClaim` (FR-S2).
  trackers = new TrackerRegistry([tracker, new GithubIssuesTracker({} as never)]);
  projects = [{ ...itsaplanProject(fake), archivedAt: null }];
  clock = Date.parse("2026-12-03T10:00:00.000Z");
  logs.length = 0;
});

afterEach(async () => {
  database.close();
  await removeTree(dir);
});

describe("ItsaplanRunner", () => {
  it("claims once per interval per agent, however many projects map it", async () => {
    // A second project mapped to the same agent: still one claim per tick (NFR-2).
    projects.push({ ...projects[0], id: "p-two", name: "Two" } as Project);
    const runner = runnerOn(database);
    expect(runner.status().state).toBe("polling");
    await tick(runner);
    await tick(runner);
    expect(claims()).toBe(1);
    clock += INTERVAL;
    await tick(runner);
    expect(claims()).toBe(2);
  });

  it("claims nothing without an itsaplan project, or for archived and GitHub projects", async () => {
    projects = [
      { ...itsaplanProject(fake), archivedAt: "2026-12-01T00:00:00.000Z" },
      { id: "p-none", name: "None", archivedAt: null, tracker: null } as unknown as Project,
      // GitHub Issues has no runner claim (NFR-3): its projects are never claimed for.
      { id: "p-gh", name: "GH", archivedAt: null, tracker: { kind: "github" } } as Project,
    ];
    const runner = runnerOn(database);
    await tick(runner);
    expect(claims()).toBe(0);
    expect(runner.status()).toEqual({ state: "off", detail: null, since: null });
  });

  it("claims for a project whose tracker has runnerClaim, and only then (FR-S2)", async () => {
    const runner = runnerOn(database);
    await tick(runner);
    expect(claims()).toBe(1);
    expect(runner.status().state).toBe("polling");

    // The same project, its tracker without the capability: no claim, whatever its kind.
    trackers = new TrackerRegistry([new TestTracker({ capabilities: { runnerClaim: false } })]);
    const off = runnerOn(database);
    clock += INTERVAL;
    await tick(off);
    await off.claimFor(itsaplanProject(fake));
    expect(claims()).toBe(1);
    expect(off.status()).toEqual({ state: "off", detail: null, since: null });
  });

  it("stores a claimed run as pending, with itsaplan's fields", async () => {
    const run = fake.queueRun({ trigger: "delegation", issueId: 7, issueIdentifier: "CDEN-7" });
    const runner = runnerOn(database);
    await tick(runner);
    expect(pending()).toMatchObject([
      {
        baseUrl: FAKE_ITSAPLAN_URL,
        runId: run.id,
        agentUserId: fake.viewer.userId,
        trigger: "delegation",
        prompt: run.prompt,
        systemPrompt: run.systemPrompt,
        attempts: 1,
        traceEvents: true,
        issueId: 7,
        issueIdentifier: "CDEN-7",
        sessionId: null,
        status: "pending",
      },
    ]);
  });

  it("keeps claimed runs across a restart", async () => {
    const run = fake.queueRun();
    await tick(runnerOn(database));
    database.close();
    database = openDatabase(join(dir, "codeden.db"));
    expect(pending().map((r) => r.runId)).toEqual([run.id]);
  });

  it("stores a run handed out again once, with its newest attempt", async () => {
    const run = fake.queueRun();
    const runner = runnerOn(database);
    await tick(runner);
    // The lease ran out (say CodeDen restarted): itsaplan hands the same run out again.
    fake.queueRun({ id: run.id, attempts: 2, prompt: "retried" });
    clock += INTERVAL;
    await tick(runner);
    // A late answer of the first attempt doesn't win over the second.
    fake.queueRun({ id: run.id, attempts: 1, prompt: "stale" });
    clock += INTERVAL;
    await tick(runner);
    expect(pending()).toMatchObject([{ runId: run.id, attempts: 2, prompt: "retried" }]);
  });

  it("stops claiming on a 409 (endpoint URL) until settings change, and says so", async () => {
    fake.invocationUrl = "https://agent.example/run";
    const runner = runnerOn(database);
    await tick(runner);
    expect(runner.status()).toEqual({
      state: "endpoint_url",
      detail: "itsaplan: This agent receives its work at its invocation URL",
      since: "2026-12-03T10:00:00.000Z",
    });
    clock += 10 * INTERVAL;
    await tick(runner);
    expect(claims()).toBe(1);
    expect(logs.some((l) => l.includes("endpoint URL"))).toBe(true);

    // The user removed the URL in itsaplan and saved the connection again.
    fake.invocationUrl = null;
    runner.settingsChanged();
    await tick(runner);
    expect(claims()).toBe(2);
    expect(runner.status().state).toBe("polling");
  });

  it("backs off on other failures without calling them an endpoint URL", async () => {
    let calls = 0;
    const runner = new ItsaplanRunner({
      db: database.db,
      projects: () => projects,
      trackers,
      claim: async () => {
        calls++;
        throw new Error("itsaplan request failed: fetch failed");
      },
      enabled: () => true,
      intervalMs: INTERVAL,
      now: () => clock,
    });
    await tick(runner);
    expect(runner.status()).toMatchObject({
      state: "polling",
      detail: "itsaplan request failed: fetch failed",
    });
    clock += INTERVAL; // the second attempt waits one interval, the third two
    await tick(runner);
    clock += INTERVAL;
    await tick(runner);
    expect(calls).toBe(2);
    expect(runner.status().state).toBe("polling");
  });

  it("refuses an unreadable claim answer instead of storing half a run", async () => {
    const runner = new ItsaplanRunner({
      db: database.db,
      projects: () => projects,
      trackers,
      claim: async () => ({ run: { id: 1 } }),
      enabled: () => true,
      now: () => clock,
    });
    await tick(runner);
    expect(pending()).toEqual([]);
    expect(runner.status().detail).toBe("itsaplan's /agent-runs/claim answer was not understood");
  });
});

describe("sync loop", () => {
  it("claims on the issue sync loop's ticks", async () => {
    const runner = runnerOn(database);
    const sync = new TrackerSync({
      trackers: { forProject: () => null } as never,
      store: {} as never,
      events: {} as never,
      projects: () => [],
    });
    sync.onTick(() => runner.tick());
    sync.start();
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));
    sync.stop();
    expect(claims()).toBe(1);
  });
});

describe("settings API", () => {
  it("reports the runner state in the itsaplan integration status", async () => {
    fake.invocationUrl = "https://agent.example/run";
    const runner = runnerOn(database);
    await tick(runner);
    const secrets = new MemorySecretStore();
    const settings = defaultSettings();
    const connection = new ItsaplanConnection({
      secrets,
      settings: { get: () => settings, update: () => settings },
      store: new EventStore(database.db),
      runner: () => runner.status(),
    });
    expect((await connection.status()).runner).toMatchObject({ state: "endpoint_url" });
  });
});

describe("stop (CDEN-255)", () => {
  it("does not store a run itsaplan hands out after stop, so it is never dispatched", async () => {
    fake.queueRun({ trigger: "delegation", issueId: 7, issueIdentifier: "CDEN-7" });
    // itsaplan has handed the run out, but its answer arrives only after the server stops.
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const runner = new ItsaplanRunner({
      db: database.db,
      projects: () => projects,
      trackers,
      claim: async (project) => {
        const body = await tracker.claimRun(project);
        await held;
        return body;
      },
      enabled: () => true,
      intervalMs: INTERVAL,
      now: () => clock,
    });
    await tick(runner);
    expect(claims()).toBe(1);

    runner.stop();
    release();
    await new Promise((resolve) => setImmediate(resolve));
    // Not stored: dispatch has nothing to take, and itsaplan hands it out again after its lease.
    expect(pending()).toEqual([]);
  });

  it("makes no new claims after stop", async () => {
    fake.queueRun({ trigger: "delegation", issueId: 7, issueIdentifier: "CDEN-7" });
    const runner = runnerOn(database);
    runner.stop();
    await tick(runner);
    clock += INTERVAL;
    await tick(runner);
    expect(claims()).toBe(0);
    expect(pending()).toEqual([]);
  });
});
