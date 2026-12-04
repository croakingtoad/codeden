import { afterEach, describe, expect, it } from "vitest";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { factorySteps } from "./support/factory-steps";

/**
 * Leaf-only building in the factory (FR-L2, FR-L3): intake never takes an epic in, a queued item
 * whose issue gains children is parked while its children come in as items of their own, work
 * already under way carries on, and an epic whose children are all removed is a leaf again.
 */

let env: FactoryEnv;
afterEach(() => env?.close());
const s = factorySteps(() => env);
const projectId = () => env.project.id;
const byIssue = (number: number) =>
  env.factory.data.items(projectId()).find((i) => i.issue?.number === number);
const openIssue = (title: string) =>
  env.gh.openIssue({ projectId: projectId(), title, author: "codeden" });
/** What the tracker sync projects when an issue gains or loses children. */
const setChildren = (number: number, count: number) =>
  Object.assign(env.gh.issue(projectId(), number) ?? {}, {
    childCount: count,
    openChildCount: count,
  });

describe("derived epics in the factory (FR-L3)", () => {
  it("never takes an epic in, and takes it in once all its children are removed", async () => {
    env = createFactoryEnv();
    s.enable();
    const epic = openIssue("Reporting");
    setChildren(epic.number, 2);
    const leaf = openIssue("Add CSV export");

    await s.tick();
    expect(byIssue(epic.number)).toBeUndefined();
    expect(byIssue(leaf.number)).toBeDefined();

    setChildren(epic.number, 0);
    await s.tick();
    expect(byIssue(epic.number)).toBeDefined();
  });

  it("parks a queued item whose issue gains children, and leaves a running build alone", async () => {
    env = createFactoryEnv();
    s.enable();
    const a = openIssue("Add a counter");
    const b = openIssue("Add a timer");
    const queued = s.backlogItem("Add a counter", a.number);
    const running = s.backlogItem("Add a timer", b.number);
    setChildren(a.number, 1);

    await s.tick();
    expect(s.item(queued.id).stage).toBe("backlog");
    expect(s.item(running.id).stage).toBe("building");
    expect(env.starts).toHaveLength(1);

    // Gaining children mid-build: the build carries on, nothing is stopped.
    setChildren(b.number, 2);
    const child = openIssue("Timer: pause button");
    await s.tick();
    expect(s.item(running.id).stage).toBe("building");
    expect(env.stopped).toEqual([]);
    // Its children are queued as normal leaves.
    expect(byIssue(child.number)).toBeDefined();

    // A leaf again: no longer parked, it waits in the queue like any other item.
    const backlog = async () => (await env.factory.status(projectId())).backlog.map((w) => w.id);
    expect(await backlog()).not.toContain(queued.id);
    setChildren(a.number, 0);
    await s.tick();
    expect(await backlog()).toContain(queued.id);
    expect(s.item(queued.id).note).toMatch(/^Waiting: /);
  });
});
