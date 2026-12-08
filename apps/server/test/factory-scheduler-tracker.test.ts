import type { FactoryItem, GithubIssue, Project } from "@codeden/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { MemorySecretStore } from "../src/services/secrets";
import { GithubIssuesTracker } from "../src/services/trackers/github/tracker";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { LifecycleScheduler } from "../src/services/trackers/lifecycle-scheduler";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanTracker } from "./fakes/itsaplan";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";

/**
 * CDEN-49 (FR-F2, FR-F3): the factory starts tracker leaves in the shared lifecycle scheduler's
 * order, holds back the ineligible ones with their reason on the item, and wakes when an issue is
 * unblocked. A GitHub project has no lifecycle and keeps today's order (NFR-3).
 */

let env: FactoryEnv;
let tracked = false;
afterEach(() => env?.close());

const fake = new FakeItsaplan();

/** The factory with the real lifecycle scheduler wired in, as the container wires it. */
function setup(tracker: "itsaplan" | "github", slots = 1) {
  env = createFactoryEnv({ limits: { maxConcurrentSessions: slots } });
  tracked = tracker === "itsaplan";
  const limits = { ...env.project.factoryLimits, trustedAuthors: ["itsaplan:ann", "ann"] };
  env.updateProject({
    factoryLimits: limits,
    // A GitHub project carries the github tracker config, as project creation gives it.
    tracker: tracker === "itsaplan" ? itsaplanTracker(fake) : { kind: "github" },
  });
  const secrets = new MemorySecretStore();
  void secrets.set("itsaplan.token", fake.key);
  const scheduler = new LifecycleScheduler({
    trackers: new TrackerRegistry([
      // The real GitHub tracker the server registers; the scheduler reads only its capabilities,
      // so it needs no client (as `github-tools.test.ts` builds it).
      new GithubIssuesTracker({} as never),
      new ItsaplanTracker({ secrets, savedBaseUrl: () => FAKE_ITSAPLAN_URL, fetch: fake.fetch }),
    ]),
    projects: { get: (id) => env.factory.ctx.projects.get(id) },
    store: { issues: () => env.gh.issues, phases: () => [], prs: () => [] },
    inbox: { find: () => null, put: (item: unknown) => item } as never,
    notify: () => undefined,
  });
  env.factory.ctx.eligibility = (project: Project) => scheduler.eligibility(project);
  env.model = async () => null;
  return {
    enable: () => env.factory.setMode(env.project.id, { mode: "software_factory", limits }),
  };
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

const tick = () => env.factory.tick(env.project.id);
const byIssue = (number: number) =>
  env.factory.data.items(env.project.id).find((i) => i.issue?.number === number) as FactoryItem;
/** The item as the board gets it: the factory status's backlog and in-progress work items. */
const onBoard = async (number: number) => {
  const status = await env.factory.status(env.project.id);
  return [...status.backlog, ...status.inProgress].find((w) => w.issue?.number === number);
};

describe("factory on the lifecycle scheduler (CDEN-49)", () => {
  it("starts the scheduler's first leaf and says why a blocked leaf waits", async () => {
    const { enable } = setup("itsaplan");
    await enable();
    const low = issue("Older, low priority", { priority: "low" });
    const blocked = issue("Blocked", { priority: "urgent", blockedBy: [`TT-${low.number}`] });
    const urgent = issue("Newer, urgent", { priority: "urgent" });
    await tick();

    expect(byIssue(urgent.number).stage).toBe("building");
    expect(byIssue(low.number)).toMatchObject({ stage: "backlog" });
    expect(byIssue(low.number).ineligible).toBeUndefined();
    expect(byIssue(blocked.number)).toMatchObject({
      stage: "backlog",
      ineligible: [
        { code: "blocked", text: `waiting on TT-${low.number}`, keys: [`TT-${low.number}`] },
      ],
    });

    // The board reads the reason from the status backlog; an eligible queued leaf carries none.
    expect(await onBoard(blocked.number)).toMatchObject({
      stage: "backlog",
      ineligible: [{ code: "blocked", text: `waiting on TT-${low.number}` }],
    });
    const eligible = await onBoard(low.number);
    expect(eligible?.stage).toBe("backlog");
    expect(eligible && "ineligible" in eligible).toBe(false);

    // Its blocker closes: the reason goes and it may start.
    low.state = "closed";
    await tick();
    expect(byIssue(blocked.number).ineligible).toBeUndefined();
    expect((await onBoard(blocked.number))?.ineligible).toBeUndefined();
  });

  it("keeps a blocked leaf in the backlog while its blocker builds, even with free slots", async () => {
    const { enable } = setup("itsaplan", 3);
    await enable();
    const low = issue("Older, low priority", { priority: "low" });
    const blocked = issue("Blocked", { priority: "urgent", blockedBy: [`TT-${low.number}`] });
    await tick();

    // Two slots stay free, yet only the blocker starts: the blocked leaf waits on it.
    expect(byIssue(low.number).stage).toBe("building");
    expect(byIssue(blocked.number)).toMatchObject({
      stage: "backlog",
      ineligible: [
        { code: "blocked", text: `waiting on TT-${low.number}`, keys: [`TT-${low.number}`] },
      ],
    });
    expect(await onBoard(blocked.number)).toMatchObject({
      stage: "backlog",
      ineligible: [{ code: "blocked", text: `waiting on TT-${low.number}` }],
    });

    // Another tick with the slots still free changes nothing while the blocker is open.
    await tick();
    expect(byIssue(blocked.number).stage).toBe("backlog");
    expect(
      env.factory.data.items(env.project.id).filter((i) => i.stage === "building"),
    ).toHaveLength(1);
  });

  it("drops the reason once a held item leaves the queue (CDEN-286)", async () => {
    const { enable } = setup("itsaplan");
    await enable();
    const blocker = issue("Blocker", { priority: "low" });
    const blocked = issue("Blocked", { blockedBy: [`TT-${blocker.number}`] });
    const other = issue("Also blocked", { blockedBy: [`TT-${blocker.number}`] });
    await tick();
    expect(byIssue(blocked.number).ineligible).toHaveLength(1);
    expect(byIssue(other.number).ineligible).toHaveLength(1);

    // Any move out of the queue drops it, whatever moved it.
    env.factory.ctx.store.updateItem(byIssue(other.number).id, (i) => ({ ...i, stage: "failed" }));
    expect(byIssue(other.number).ineligible).toBeUndefined();

    // Its own issue closes while it is held: it finishes, and no longer says it waits.
    Object.assign(blocked, { state: "closed", stateReason: "not_planned" });
    await tick();
    expect(byIssue(blocked.number).stage).toBe("rejected");
    expect(byIssue(blocked.number).ineligible).toBeUndefined();
    const status = await env.factory.status(env.project.id);
    const work = status.recent.find((w) => w.issue?.number === blocked.number);
    expect(work && "ineligible" in work).toBe(false);
  });

  it("wakes the loop when an issue is unblocked", async () => {
    const { enable } = setup("itsaplan");
    await enable();
    env.factory.start();
    const soon = vi.spyOn(env.factory, "soon").mockImplementation(() => undefined);
    const unblocked = issue("Now free");
    env.store.append([
      {
        type: "issue.unblocked",
        sessionId: null,
        payload: { issue: unblocked, by: "TT-1" },
      },
    ]);
    expect(soon).toHaveBeenCalledWith(env.project.id);
  });

  it("never holds a GitHub issue back: it has no lifecycle (NFR-3)", async () => {
    const { enable } = setup("github", 2);
    await enable();
    const plain = issue("Plain");
    const linked = issue("Says it is blocked", { priority: "urgent", blockedBy: ["#999"] });
    await tick();

    // The project resolves the real GitHub tracker, whose capabilities have no lifecycle.
    const project = env.factory.ctx.projects.get(env.project.id);
    expect(project.tracker?.kind).toBe("github");
    expect(env.factory.ctx.eligibility?.(project)).toBeNull();
    for (const started of [plain, linked]) {
      expect(byIssue(started.number).stage).toBe("building");
      expect(byIssue(started.number).ineligible).toBeUndefined();
      const work = await onBoard(started.number);
      expect(work).toBeDefined();
      expect(work && "ineligible" in work).toBe(false);
    }
  });
});
