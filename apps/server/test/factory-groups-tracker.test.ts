import {
  FactoryDigest,
  type FactoryItem,
  FactoryScorecard,
  type FactoryWorkItem,
  type GithubIssue,
  type Project,
  type TrackerPhase,
} from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { MemorySecretStore } from "../src/services/secrets";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { LifecycleScheduler } from "../src/services/trackers/lifecycle-scheduler";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanTracker } from "./fakes/itsaplan";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";

/**
 * CDEN-54 (FR-F8): the board's work items carry their parent key, epic and cycle; the scorecard
 * (with `groupBy`) and the digest report done/total, PRs merged, spend and blocked items per epic
 * and per cycle. A GitHub project gets none of it (NFR-3).
 */

let env: FactoryEnv;
let tracked = false;
afterEach(() => env?.close());

const fake = new FakeItsaplan();
const YEAR = 365 * 24 * 60 * 60 * 1000;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const cycle4: TrackerPhase = { id: "c4", name: "Cycle 4", startsAt: at(-YEAR), endsAt: at(YEAR) };
const cycle5: TrackerPhase = {
  id: "c5",
  name: "Cycle 5",
  startsAt: at(YEAR),
  endsAt: at(2 * YEAR),
};

/** The factory with the real lifecycle scheduler wired in, as the container wires it. */
function setup(tracker: "itsaplan" | "github") {
  env = createFactoryEnv({ limits: { maxConcurrentSessions: 1 } });
  tracked = tracker === "itsaplan";
  const limits = { ...env.project.factoryLimits, trustedAuthors: ["itsaplan:ann", "ann"] };
  env.updateProject({
    factoryLimits: limits,
    ...(tracked ? { tracker: itsaplanTracker(fake) } : {}),
  });
  const secrets = new MemorySecretStore();
  void secrets.set("itsaplan.token", fake.key);
  const scheduler = new LifecycleScheduler({
    trackers: new TrackerRegistry([
      new ItsaplanTracker({ secrets, savedBaseUrl: () => FAKE_ITSAPLAN_URL, fetch: fake.fetch }),
    ]),
    projects: { get: (id) => env.factory.ctx.projects.get(id) },
    store: { issues: () => env.gh.issues, phases: () => [cycle4, cycle5], prs: () => [] },
    inbox: { find: () => null, put: (item: unknown) => item } as never,
    notify: () => undefined,
  });
  env.factory.ctx.eligibility = (project: Project) => scheduler.eligibility(project);
  env.model = async () => null;
  // As the itsaplan tracker reports it (`hierarchy` > 0); GitHub Issues don't nest.
  env.gh.nests = tracked;
  return env.factory.setMode(env.project.id, { mode: "software_factory", limits });
}

function issue(title: string, fields: Partial<GithubIssue> = {}): GithubIssue {
  const opened = env.gh.openIssue({ projectId: env.project.id, title, author: "ann" });
  Object.assign(opened, {
    ...(tracked ? { tracker: "itsaplan", key: `TT-${opened.number}` } : {}),
    type: "bug",
    typeName: "Bug",
    ...fields,
  });
  return opened;
}

const byIssue = (number: number) =>
  env.factory.data.items(env.project.id).find((i) => i.issue?.number === number) as FactoryItem;
const board = async (): Promise<FactoryWorkItem[]> => {
  const s = await env.factory.status(env.project.id);
  return [...s.backlog, ...s.inProgress, ...s.recent];
};
const onBoard = async (number: number) => (await board()).find((w) => w.issue?.number === number);

/** Merge an item the way the loop records it, and spend on its builder session. */
function merge(number: number, usd: number) {
  const item = byIssue(number);
  const now = env.now().toISOString();
  env.factory.data.updateItem(item.id, (i) => ({
    ...i,
    stage: "merged",
    mergedAt: now,
    finishedAt: now,
  }));
  if (item.builderSessionId) env.spendOn(item.builderSessionId, usd);
}

describe("board, scorecard and digest by epic and cycle (CDEN-54)", () => {
  it("groups the work by epic and by cycle, with an item that has neither", async () => {
    await setup("itsaplan");
    const epic = issue("Factory on trackers", { childCount: 3, openChildCount: 3 });
    const ek = `TT-${epic.number}`;
    const first = issue("First", { parentKey: ek, phase: cycle4, priority: "urgent" });
    const blocked = issue("Blocked", {
      parentKey: ek,
      phase: cycle4,
      blockedBy: [`TT-${first.number}`],
    });
    const later = issue("Later", { parentKey: ek, phase: cycle5 });
    const loose = issue("Loose", { priority: "low" });
    await env.factory.tick(env.project.id);

    expect(byIssue(first.number).stage).toBe("building");
    expect(byIssue(blocked.number).ineligible?.[0]?.code).toBe("blocked");

    // The card carries its parent key; the lanes read the epic and the cycle.
    expect(await onBoard(blocked.number)).toMatchObject({
      parentKey: ek,
      epic: { id: ek, name: "Factory on trackers" },
      cycle: { id: "c4", name: "Cycle 4" },
    });
    expect(await onBoard(later.number)).toMatchObject({ cycle: { id: "c5", name: "Cycle 5" } });
    const plain = await onBoard(loose.number);
    expect(plain && ["parentKey", "epic", "cycle"].some((k) => k in plain)).toBe(false);

    merge(first.number, 1.5);

    const byEpic = await env.factory.scorecard(env.project.id, 30, "epic");
    expect(FactoryScorecard.parse(byEpic)).toEqual(byEpic);
    expect(byEpic.groupBy).toBe("epic");
    expect(byEpic.groups).toEqual([
      {
        group: { id: ek, name: "Factory on trackers" },
        done: 1,
        total: 3,
        prsMerged: 1,
        spendUsd: 1.5,
        blocked: 1,
      },
      { group: null, done: 0, total: 1, prsMerged: 0, spendUsd: 0, blocked: 0 },
    ]);

    const byCycle = await env.factory.scorecard(env.project.id, 30, "cycle");
    expect(byCycle.groups).toEqual([
      expect.objectContaining({ group: cycle(cycle4), done: 1, total: 2, blocked: 1 }),
      expect.objectContaining({ group: cycle(cycle5), done: 0, total: 1, blocked: 0 }),
      expect.objectContaining({ group: null, total: 1 }),
    ]);

    // Without `groupBy` the scorecard is as before.
    const card = await env.factory.scorecard(env.project.id, 30);
    expect("groups" in card || "groupBy" in card).toBe(false);

    const digest = await env.factory.digestNow(env.project.id);
    expect(FactoryDigest.parse(digest)).toEqual(digest);
    expect(digest.groups?.epics).toEqual(byEpic.groups);
    expect(digest.groups?.cycles).toEqual(byCycle.groups);
    expect(digest.text).toContain(
      `By epic:\n- ${ek} Factory on trackers: 1/3 done, 1 PR merged, $1.50 spent, 1 blocked\n- No epic: 0/1 done, 0 PRs merged, $0.00 spent, 0 blocked`,
    );
    expect(digest.text).toContain(
      "By cycle:\n- Cycle 4: 1/2 done, 1 PR merged, $1.50 spent, 1 blocked\n- Cycle 5: 0/1 done, 0 PRs merged, $0.00 spent, 0 blocked\n- No cycle:",
    );
  });

  it("shows an epic whose parent isn't in the projection by its key once (CDEN-299)", async () => {
    await setup("itsaplan");
    // The parent was never synced: an epic in another project, so no issue carries its key.
    const ek = "OTHER-6";
    const child = issue("Child of an unsynced epic", { parentKey: ek });
    await env.factory.tick(env.project.id);
    merge(child.number, 1);

    expect(await onBoard(child.number)).toMatchObject({
      parentKey: ek,
      epic: { id: ek, name: "" },
    });
    const byEpic = await env.factory.scorecard(env.project.id, 30, "epic");
    expect(byEpic.groups).toEqual([
      expect.objectContaining({ group: { id: ek, name: "" }, done: 1, total: 1 }),
    ]);
    const digest = await env.factory.digestNow(env.project.id);
    expect(digest.text).toContain(`By epic:\n- ${ek}: 1/1 done, 1 PR merged, $1.00 spent`);
    expect(digest.text).not.toContain(`${ek} ${ek}`);
  });

  it("leaves a GitHub project's board, scorecard and digest as they were (NFR-3)", async () => {
    await setup("github");
    const first = issue("First");
    issue("Second");
    await env.factory.tick(env.project.id);
    merge(first.number, 1);

    for (const w of await board()) {
      expect(["parentKey", "epic", "cycle"].some((k) => k in w)).toBe(false);
    }
    const card = await env.factory.scorecard(env.project.id, 30);
    expect("groups" in card || "groupBy" in card).toBe(false);
    expect((await env.factory.scorecard(env.project.id, 30, "epic")).groups).toEqual([]);
    const digest = await env.factory.digestNow(env.project.id);
    expect("groups" in digest).toBe(false);
    expect(digest.text).not.toMatch(/By epic|By cycle/);
  });
});

function cycle(p: TrackerPhase) {
  return { id: p.id, name: p.name };
}
