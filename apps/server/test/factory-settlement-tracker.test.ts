import type { FactoryItem } from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { FactoryContext } from "../src/services/factory/context";
import { TrackerFactoryIssues } from "../src/services/factory/issues-port";
import type { GithubService } from "../src/services/github/github-service";
import { GithubStore } from "../src/services/github/store";
import { MemorySecretStore } from "../src/services/secrets";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { TrackerStatusMoves } from "../src/services/trackers/status-moves";
import { TrackerSync } from "../src/services/trackers/sync";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanTracker } from "./fakes/itsaplan";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { factorySteps } from "./support/factory-steps";

/**
 * CDEN-53 (FR-F7, FR-W1): on an itsaplan project the factory's give-up and drop put the issue
 * back in an unstarted column with the reason, and a closed issue settles its item in the
 * tracker's words while the parent rolls up. The issues live in the fake itsaplan, reach the
 * factory through the tracker sync and the real issue projection, and every move goes through
 * the itsaplan tracker. GitHub projects keep "closed on GitHub" (`factory-needs-you.test.ts`).
 */

let env: FactoryEnv;
let plan: FakeItsaplan;
let sync: TrackerSync;
let moves: TrackerStatusMoves;
const { item, tick, enable, backlogItem } = factorySteps(() => env);

afterEach(() => {
  moves?.stop();
  env?.close();
});

function setup() {
  env = createFactoryEnv();
  plan = new FakeItsaplan();
  env.updateProject({ tracker: itsaplanTracker(plan) });
  const secrets = new MemorySecretStore();
  void secrets.set("itsaplan.token", plan.key);
  const trackers = new TrackerRegistry([
    new ItsaplanTracker({ secrets, savedBaseUrl: () => FAKE_ITSAPLAN_URL, fetch: plan.fetch }),
  ]);
  const ctx = env.factory.ctx;
  const projects = { get: (id: string) => ctx.projects.get(id) };
  const issues = new GithubStore(env.db.db);
  sync = new TrackerSync({
    trackers,
    store: issues,
    events: env.store,
    projects: () => [ctx.projects.get(env.project.id)],
  });
  // The factory reads and links issues through the tracker; PRs stay on the scripted code host.
  const onTracker = new TrackerFactoryIssues({
    trackers,
    projects,
    github: { data: issues } as unknown as GithubService,
  });
  const throughTracker = new Set<PropertyKey>(["issue", "issueOnCodeHost", "closes"]);
  ctx.issues = new Proxy(env.gh, {
    get: (target, prop) =>
      throughTracker.has(prop)
        ? Reflect.get(onTracker, prop, onTracker).bind(onTracker)
        : Reflect.get(target, prop, target),
  }) as FactoryContext["issues"];
  moves = new TrackerStatusMoves({
    events: env.store,
    trackers,
    projects,
    store: issues,
    rollups: issues,
    inbox: env.inbox,
  });
  moves.start();
}

/** Lets queued moves (`setImmediate`, then the fake's async fetch) run to the end. */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
}

/** Sync the tracker and let the moves it caused land, `rounds` times (one tree level each). */
async function syncNow(rounds = 1): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await sync.syncProject(env.project.id);
    await settle();
  }
}

const stateOf = (id: number) =>
  plan.project.columns.find((c) => c.id === plan.issues.get(id)?.columnId)?.stateType;
const moveTo = (id: number, stateType: string) =>
  plan.touch(id, (i) => {
    i.columnId = plan.column(stateType);
  });
/** Comments on the issue, without the marker CodeDen hides in its own. */
const commentsOn = (id: number) =>
  plan.entries
    .filter((e) => e.issueId === id && e.kind === "comment")
    .map((e) => (e.body ?? "").replace(/\s*<!-- codeden -->\s*$/, ""));

const STOPPED = "The builder session stopped without a pull request";

/** A leaf of an epic (beside a completed sibling) that the factory starts, then gives up on. */
async function givenUp() {
  const epic = plan.addIssue({ title: "Epic" });
  const done = plan.addIssue({ title: "Done already", columnId: plan.column("completed") });
  const leaf = plan.addIssue({ title: "Add a counter", columnId: plan.column("unstarted") });
  for (const child of [done, leaf]) plan.touch(child.id, (i) => (i.parentId = epic.id));
  await syncNow();
  await enable();
  const created = backlogItem("Add a counter", leaf.sequenceNumber);
  await tick();
  await settle();
  expect(stateOf(leaf.id)).toBe("started");
  await syncNow(); // the started leaf starts its epic (rollup)

  const builder = item(created.id).builderSessionId as string;
  expect(builder).toBeTruthy();
  await env.setStatus(builder, "stopped");
  await tick();
  await settle();
  expect(item(created.id)).toMatchObject({ stage: "failed", reason: STOPPED });
  return { epic, leaf, id: created.id };
}

describe("factory status moves on an itsaplan project (CDEN-53, FR-W1)", () => {
  it("giving up puts the issue back in an unstarted column with the reason", async () => {
    setup();
    const { leaf } = await givenUp();
    expect(stateOf(leaf.id)).toBe("unstarted");
    expect(commentsOn(leaf.id)).toEqual([
      `CodeDen's software factory gave up on this issue and put it back to do: ${STOPPED}`,
    ]);
  });

  it("dropping the item puts a started issue back with the reason", async () => {
    setup();
    const { leaf, id } = await givenUp();
    // Someone took the issue up again in itsaplan; then the item is dismissed in CodeDen.
    moveTo(leaf.id, "started");
    await syncNow();
    const dropped = env.factory.dismiss(env.project.id, id, { reason: "Not needed" }, "user");
    await settle();
    expect(dropped).toMatchObject({ stage: "rejected", reason: "Dismissed by you: Not needed" });
    expect(stateOf(leaf.id)).toBe("unstarted");
    expect(commentsOn(leaf.id).at(-1)).toBe(
      "CodeDen's software factory dropped this issue and put it back to do: Dismissed by you: Not needed",
    );
  });
});

describe("closed-issue settlement on an itsaplan project (CDEN-53, FR-F7)", () => {
  it("a closed issue settles its failed item in the tracker's words, and the epic rolls up", async () => {
    setup();
    const { epic, leaf, id } = await givenUp();
    expect(stateOf(epic.id)).toBe("started");
    const before = commentsOn(leaf.id);

    moveTo(leaf.id, "canceled");
    await syncNow(2);
    await tick();
    await settle();
    expect(item(id)).toMatchObject({
      stage: "rejected",
      reason: "The issue was closed in the tracker as not planned",
    });
    // The settled item moves nothing: the issue stays canceled, with no further comment.
    expect(stateOf(leaf.id)).toBe("canceled");
    expect(commentsOn(leaf.id)).toEqual(before);
    // Every child closed: the epic completes with its summary, the canceled leaf noted.
    expect(stateOf(epic.id)).toBe("completed");
    expect(commentsOn(epic.id).join("\n")).toContain("canceled, not counted");
  });

  it("a queued item whose issue closed finishes in the tracker's words", async () => {
    setup();
    const leaf = plan.addIssue({ title: "Old idea", columnId: plan.column("unstarted") });
    await syncNow();
    await enable();
    const created = backlogItem("Old idea", leaf.sequenceNumber);
    moveTo(leaf.id, "completed");
    await syncNow();
    await tick();
    const done = item(created.id) as FactoryItem;
    expect(done).toMatchObject({
      stage: "rejected",
      reason: "The issue was closed in the tracker",
    });
    expect(done.builderSessionId ?? null).toBeNull();
  });
});
