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
 * CDEN-68 (FR-L13, FR-L1, FR-L4): on a tracker with initiatives, the board's work items carry
 * their initiative, and the scorecard (`groupBy=initiative`) and the digest report done/total,
 * PRs merged, spend and blocked items per initiative, beside epic and cycle. Initiatives are
 * reporting groups, never phases. A GitHub project gets none of it (NFR-3).
 */

let env: FactoryEnv;
let tracked = false;
afterEach(() => env?.close());

const fake = new FakeItsaplan();
const YEAR = 365 * 24 * 60 * 60 * 1000;
const at = (ms: number) => new Date(Date.now() + ms).toISOString();
const cycle4: TrackerPhase = { id: "c4", name: "Cycle 4", startsAt: at(-YEAR), endsAt: at(YEAR) };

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
  const itsaplan = new ItsaplanTracker({
    secrets,
    savedBaseUrl: () => FAKE_ITSAPLAN_URL,
    fetch: fake.fetch,
  });
  const scheduler = new LifecycleScheduler({
    trackers: new TrackerRegistry([itsaplan]),
    projects: { get: (id) => env.factory.ctx.projects.get(id) },
    store: { issues: () => env.gh.issues, phases: () => [cycle4], prs: () => [] },
    inbox: { find: () => null, put: (item: unknown) => item } as never,
    notify: () => undefined,
  });
  env.factory.ctx.eligibility = (project: Project) => scheduler.eligibility(project);
  env.model = async () => null;
  // As the itsaplan tracker reports it; GitHub Issues neither nest nor have initiatives.
  env.gh.nests = tracked;
  env.gh.initiatives = tracked && itsaplan.capabilities.initiatives === true;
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

const TRACKERS = "Pluggable trackers";
const ref = { id: "2", name: TRACKERS };
/** The initiative fields itsaplan's sync projects: the id beside the title. */
const trackers = { initiative: TRACKERS, initiativeId: "2" };
const billing = { initiative: "Billing", initiativeId: "3" };

describe("board, scorecard and digest by initiative (CDEN-68)", () => {
  it("groups the work by initiative, with an item that has none, beside epic and cycle", async () => {
    await setup("itsaplan");
    const first = issue("First", { ...trackers, phase: cycle4, priority: "urgent" });
    const blocked = issue("Blocked", {
      ...trackers,
      phase: cycle4,
      blockedBy: [`TT-${first.number}`],
    });
    const other = issue("Other", { ...billing, priority: "high" });
    const loose = issue("Loose", { priority: "low" });
    await env.factory.tick(env.project.id);

    expect(byIssue(first.number).stage).toBe("building");
    expect(byIssue(blocked.number).ineligible?.[0]?.code).toBe("blocked");

    // The card carries its initiative for the board's lanes; an item without one has none.
    expect(await onBoard(blocked.number)).toMatchObject({ initiative: ref, cycle: { id: "c4" } });
    expect(await onBoard(other.number)).toMatchObject({
      initiative: { id: "3", name: "Billing" },
    });
    expect(await onBoard(loose.number)).not.toHaveProperty("initiative");

    merge(first.number, 2.25);

    const byInitiative = await env.factory.scorecard(env.project.id, 30, "initiative");
    expect(FactoryScorecard.parse(byInitiative)).toEqual(byInitiative);
    expect(byInitiative.groupBy).toBe("initiative");
    expect(byInitiative.groups).toEqual([
      {
        group: { id: "3", name: "Billing" },
        done: 0,
        total: 1,
        prsMerged: 0,
        spendUsd: 0,
        blocked: 0,
      },
      { group: ref, done: 1, total: 2, prsMerged: 1, spendUsd: 2.25, blocked: 1 },
      { group: null, done: 0, total: 1, prsMerged: 0, spendUsd: 0, blocked: 0 },
    ]);

    // Initiatives are never phases (FR-L4): the cycle grouping is unchanged by them.
    const byCycle = await env.factory.scorecard(env.project.id, 30, "cycle");
    expect(byCycle.groups?.map((g) => [g.group?.id ?? null, g.total])).toEqual([
      ["c4", 2],
      [null, 2],
    ]);

    // Without `groupBy` the scorecard is as before.
    const card = await env.factory.scorecard(env.project.id, 30);
    expect("groups" in card || "groupBy" in card).toBe(false);

    const digest = await env.factory.digestNow(env.project.id);
    expect(FactoryDigest.parse(digest)).toEqual(digest);
    expect(digest.groups?.initiatives).toEqual(byInitiative.groups);
    expect(digest.groups?.cycles).toEqual(byCycle.groups);
    expect(digest.text).toContain(
      [
        "By initiative:",
        "- Billing: 0/1 done, 0 PRs merged, $0.00 spent, 0 blocked",
        `- ${TRACKERS}: 1/2 done, 1 PR merged, $2.25 spent, 1 blocked`,
        "- No initiative: 0/1 done, 0 PRs merged, $0.00 spent, 0 blocked",
      ].join("\n"),
    );
  });

  it("reports initiatives even when no item has an epic or a cycle", async () => {
    await setup("itsaplan");
    const only = issue("Only", trackers);
    await env.factory.tick(env.project.id);
    merge(only.number, 1);

    const digest = await env.factory.digestNow(env.project.id);
    expect(digest.groups).toEqual({
      epics: [],
      cycles: [],
      initiatives: [{ group: ref, done: 1, total: 1, prsMerged: 1, spendUsd: 1, blocked: 0 }],
    });
    expect(digest.text).not.toMatch(/By epic|By cycle/);
    expect(digest.text).toContain(`By initiative:\n- ${TRACKERS}: 1/1 done`);
  });

  it("keys an initiative on its id: same-titled initiatives stay apart (CDEN-302)", async () => {
    await setup("itsaplan");
    const a = issue("A", { initiative: "Roadmap", initiativeId: "7" });
    const b = issue("B", { initiative: "Roadmap", initiativeId: "8" });
    // Synced before ids were kept: grouped by its title until its next sync, apart from both.
    const legacy = issue("Legacy", { initiative: "Roadmap" });
    await env.factory.tick(env.project.id);

    expect((await onBoard(a.number))?.initiative).toEqual({ id: "7", name: "Roadmap" });
    expect((await onBoard(b.number))?.initiative).toEqual({ id: "8", name: "Roadmap" });
    expect((await onBoard(legacy.number))?.initiative).toEqual({
      id: "title:Roadmap",
      name: "Roadmap",
    });
    const groups = (await env.factory.scorecard(env.project.id, 30, "initiative")).groups ?? [];
    expect(groups.map((g) => [g.group?.id, g.group?.name, g.total])).toEqual([
      ["7", "Roadmap", 1],
      ["8", "Roadmap", 1],
      ["title:Roadmap", "Roadmap", 1],
    ]);
  });

  it("leaves a GitHub project's board, scorecard and digest as they were (NFR-3)", async () => {
    await setup("github");
    // Even an initiative in the projection is not reported on a tracker without initiatives.
    const first = issue("First", trackers);
    issue("Second");
    await env.factory.tick(env.project.id);
    merge(first.number, 1);

    for (const w of await board()) {
      expect(["parentKey", "epic", "cycle", "initiative"].some((k) => k in w)).toBe(false);
    }
    const card = await env.factory.scorecard(env.project.id, 30);
    expect("groups" in card || "groupBy" in card).toBe(false);
    expect((await env.factory.scorecard(env.project.id, 30, "initiative")).groups).toEqual([]);
    const digest = await env.factory.digestNow(env.project.id);
    expect("groups" in digest).toBe(false);
    expect(digest.text).not.toMatch(/By epic|By cycle|By initiative/);
  });
});
