import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GithubService } from "../src/services/github/github-service";
import { ProjectService } from "../src/services/projects/project-service";
import type { RunnerPort } from "../src/services/runner-port";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanTracker } from "./fakes/itsaplan";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * CDEN-283: the production `storedIssueById` wiring in `GithubService` (a lookup through
 * `GithubStore` by itsaplan id among the open rows). After a restart from a cursor without
 * `numbers` (CDEN-279) a deleted issue's number is unknown, so only that lookup finds the row
 * to close. Over a real SQLite store; the restart is a second `GithubService` on the same db.
 */

const ts = "2026-11-07T10:00:00.000Z";

let env: GithubEnv;
let fake: FakeItsaplan;
let realFetch: typeof fetch;

const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.origin !== FAKE_ITSAPLAN_URL) return new Response("{}", { status: 404 });
  return fake.fetch(url.toString(), init);
};

beforeEach(async () => {
  fake = new FakeItsaplan();
  realFetch = globalThis.fetch;
  // The production `ItsaplanTracker` gets no `fetch`: it uses the global one.
  globalThis.fetch = fakeFetch;
  env = createGithubEnv();
  await env.secrets.set("itsaplan.token", fake.key);
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  await env.close();
});

/** A new server process over the same database: nothing it lists in memory from before. */
function restartedService(): GithubService {
  const exec = async () => ({ code: 0, stdout: "", stderr: "" }) as never;
  return new GithubService({
    db: env.db.db,
    store: env.store,
    projects: new ProjectService({ db: env.db.db, store: env.store, exec, projectsDir: env.dir }),
    repo: env.repo,
    runner: { isConnected: () => false } as unknown as RunnerPort,
    artifacts: env.artifacts,
    inbox: env.inbox,
    exec,
    secrets: env.secrets,
    home: env.dir,
    itsaplanBaseUrl: () => env.itsaplanBaseUrl,
  });
}

describe("itsaplan deletion by id over a real store (CDEN-283)", () => {
  it("closes the stored row of an issue deleted after a restart from a cursor without numbers", async () => {
    const id = env.localProject.id;
    const project = { ...env.localProject, tracker: itsaplanTracker(fake), updatedAt: ts };
    env.store.append([{ type: "project.updated", sessionId: null, payload: { project } }]);
    const keep = fake.addIssue({ title: "Keep me" });
    const doomed = fake.addIssue({ title: "Deleted" });

    await env.service.trackerSync.syncProject(id);
    const stored = env.service.data.issues(id, "open").find((i) => i.title === "Deleted");
    expect(stored?.externalId).toBe(String(doomed.id));

    // A cursor written before CDEN-105 has no `numbers`.
    const state = env.service.data.trackerState(id);
    const { numbers: _, ...older } = JSON.parse(state.cursor ?? "");
    env.service.data.saveTrackerState(id, {
      ...state,
      tracker: "itsaplan",
      cursor: JSON.stringify(older),
    });
    const restarted = restartedService();

    fake.touch(doomed.id);
    fake.issues.delete(doomed.id);
    await restarted.trackerSync.syncProject(id);

    const rows = restarted.data.issues(id, "all");
    expect(rows.find((i) => i.externalId === String(doomed.id))).toMatchObject({
      state: "closed",
      stateReason: "not_planned",
    });
    expect(rows.find((i) => i.externalId === String(keep.id))?.state).toBe("open");
    expect(restarted.data.issues(id, "open").map((i) => i.title)).toEqual(["Keep me"]);
  });
});
