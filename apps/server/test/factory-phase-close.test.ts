import type { FactoryItem, GithubIssue, Project, TrackerPhase } from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { NoticeDraft } from "../src/services/orchestration/notices";
import { MemorySecretStore } from "../src/services/secrets";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { LifecycleScheduler } from "../src/services/trackers/lifecycle-scheduler";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanTracker } from "./fakes/itsaplan";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";

/**
 * CDEN-52 (FR-F6): once the factory settles the active cycle's last leaf, the phase closes through
 * the shared lifecycle scheduler, once. With "Advance phases automatically" the next cycle's leaves
 * are taken on in the same tick; without it they wait. A GitHub project has no phases (NFR-3).
 */

let env: FactoryEnv;
afterEach(() => env?.close());

const fake = new FakeItsaplan();
const DAY = 86_400_000;

let C1: TrackerPhase;
let C2: TrackerPhase;
let notices: NoticeDraft[];
let tracked = false;
/** Whether the tracker's store holds cycles (false: an itsaplan project without cycles). */
let withCycles = true;

/** The real lifecycle scheduler over the env's issues and inbox, wired as the container wires it. */
function wire() {
  const secrets = new MemorySecretStore();
  void secrets.set("itsaplan.token", fake.key);
  const scheduler = new LifecycleScheduler({
    trackers: new TrackerRegistry([
      new ItsaplanTracker({ secrets, savedBaseUrl: () => FAKE_ITSAPLAN_URL, fetch: fake.fetch }),
    ]),
    projects: { get: (id) => env.factory.ctx.projects.get(id) },
    store: {
      issues: () => env.gh.issues,
      phases: () => (withCycles ? [C1, C2] : []),
      prs: () => [],
    },
    inbox: env.inbox,
    notify: (draft) => notices.push(draft),
    now: () => env.now(),
  });
  env.factory.ctx.eligibility = (project: Project) => scheduler.eligibility(project);
  env.factory.ctx.closePhases = (project: Project) => scheduler.checkPhases(project.id);
}

function setup(tracker: "itsaplan" | "github", advancePhasesAutomatically = false, cycles = true) {
  env = createFactoryEnv({ limits: { maxConcurrentSessions: 4 } });
  notices = [];
  tracked = tracker === "itsaplan";
  withCycles = cycles;
  const now = env.now().getTime();
  C1 = { id: "c1", name: "Cycle 1", startsAt: iso(now - 7 * DAY), endsAt: iso(now + 7 * DAY) };
  C2 = { id: "c2", name: "Cycle 2", startsAt: iso(now + 8 * DAY), endsAt: iso(now + 21 * DAY) };
  const limits = { ...env.project.factoryLimits, trustedAuthors: ["itsaplan:ann", "ann"] };
  const itsaplan = itsaplanTracker(fake);
  env.updateProject({
    factoryLimits: limits,
    ...(tracker === "itsaplan" && itsaplan.kind === "itsaplan"
      ? { tracker: { ...itsaplan, advancePhasesAutomatically } }
      : {}),
  });
  wire();
  env.model = async () => null;
  return env.factory.setMode(env.project.id, { mode: "software_factory", limits });
}

function iso(ms: number) {
  return new Date(ms).toISOString();
}

function leaf(title: string, phase: TrackerPhase | null): GithubIssue {
  const opened = env.gh.openIssue({ projectId: env.project.id, title, author: "ann" });
  Object.assign(opened, {
    ...(tracked ? { tracker: "itsaplan", key: `TT-${opened.number}`, phase } : {}),
    type: "bug",
    typeName: "Bug",
  });
  return opened;
}

const tick = () => env.factory.tick(env.project.id);
const byIssue = (number: number) =>
  env.factory.data.items(env.project.id).find((i) => i.issue?.number === number) as FactoryItem;
const phaseClosed = () => notices.filter((n) => n.type === "phase.closed");
const closedInbox = (phase: TrackerPhase) =>
  env.inbox.find(`inbox:phase-closed:${env.project.id}:${phase.id}`);

/** Both of cycle 1's leaves fail, then their issues close: the factory settles them together. */
async function settleCycleOne(a: GithubIssue, b: GithubIssue) {
  for (const i of [a, b]) {
    env.factory.ctx.store.updateItem(byIssue(i.number).id, (it) => ({ ...it, stage: "failed" }));
    Object.assign(i, { state: "closed", stateReason: "completed" });
  }
  await tick();
}

describe("factory phase close (CDEN-52)", () => {
  it("closes the phase once when it settles the last leaves, and the next cycle waits", async () => {
    await setup("itsaplan", false);
    const a = leaf("A", C1);
    const b = leaf("B", C1);
    const next = leaf("Next", C2);
    await tick();
    expect(byIssue(a.number).stage).toBe("building");
    expect(byIssue(b.number).stage).toBe("building");
    expect(byIssue(next.number)).toMatchObject({
      stage: "backlog",
      ineligible: [{ code: "other_phase", text: "next cycle (Cycle 2)" }],
    });
    expect(phaseClosed()).toHaveLength(0);

    await settleCycleOne(a, b);
    expect(byIssue(a.number).stage).toBe("rejected");
    expect(byIssue(b.number).stage).toBe("rejected");
    // The two last leaves settled in one tick: one close, with its summary in the inbox.
    expect(phaseClosed()).toHaveLength(1);
    expect(phaseClosed()[0]).toMatchObject({
      id: `phase.closed:${env.project.id}:c1`,
      data: { phase: { id: "c1", name: "Cycle 1" }, closedLeaves: 2, nextPhase: null },
    });
    expect(closedInbox(C1)?.body).toContain("Cycle 1 is complete: 2 leaves closed.");
    // Phases advance by hand: the next cycle's leaf still waits, saying why.
    expect(byIssue(next.number)).toMatchObject({
      stage: "backlog",
      ineligible: [{ code: "other_phase" }],
    });

    // Later ticks and a server restart (a fresh scheduler, same inbox) don't close it again.
    await tick();
    env.restart();
    wire();
    await tick();
    expect(phaseClosed()).toHaveLength(1);
    expect(byIssue(next.number).stage).toBe("backlog");

    // Advanced by hand (cycle 2 started): its leaf is taken on.
    C2 = { ...C2, startsAt: iso(env.now().getTime() - 1000) };
    await tick();
    expect(byIssue(next.number).stage).toBe("building");
    expect(byIssue(next.number).ineligible).toBeUndefined();
  });

  it("with phases advancing automatically, the next cycle's leaves start in the same tick", async () => {
    await setup("itsaplan", true);
    const a = leaf("A", C1);
    const b = leaf("B", C1);
    const next = leaf("Next", C2);
    await tick();
    expect(byIssue(next.number).stage).toBe("backlog");

    await settleCycleOne(a, b);
    expect(phaseClosed()).toHaveLength(1);
    expect(phaseClosed()[0]?.data).toMatchObject({ nextPhase: { id: "c2", name: "Cycle 2" } });
    expect(closedInbox(C1)?.body).toContain("Next phase: Cycle 2");
    expect(byIssue(next.number).stage).toBe("building");
    expect(byIssue(next.number).ineligible).toBeUndefined();
    // Cycle 2 is open but not done: nothing more closes.
    await tick();
    expect(phaseClosed()).toHaveLength(1);
    expect(closedInbox(C2)).toBeUndefined();
  });

  it("leaves a GitHub project alone: no phases, nothing closes (NFR-3)", async () => {
    await setup("github", true);
    const a = leaf("A", null);
    const b = leaf("B", null);
    await tick();
    expect(byIssue(a.number).stage).toBe("building");
    expect(byIssue(b.number).stage).toBe("building");

    await settleCycleOne(a, b);
    expect(byIssue(a.number).stage).toBe("rejected");
    expect(phaseClosed()).toHaveLength(0);
    expect(env.inbox.list().some((i) => i.id.startsWith("inbox:phase-closed:"))).toBe(false);
  });

  it("leaves an itsaplan project without cycles alone: no phases, nothing closes (NFR-3)", async () => {
    await setup("itsaplan", true, false);
    const a = leaf("A", null);
    const b = leaf("B", null);
    await tick();
    expect(byIssue(a.number).stage).toBe("building");
    expect(byIssue(b.number).stage).toBe("building");

    await settleCycleOne(a, b);
    expect(byIssue(a.number).stage).toBe("rejected");
    expect(byIssue(b.number).stage).toBe("rejected");
    expect(phaseClosed()).toHaveLength(0);
    expect(env.inbox.list().some((i) => i.id.startsWith("inbox:phase-closed:"))).toBe(false);
    // Later ticks don't invent a phase to close either.
    await tick();
    expect(phaseClosed()).toHaveLength(0);
  });
});
