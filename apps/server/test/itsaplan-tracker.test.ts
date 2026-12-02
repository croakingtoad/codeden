import { Project } from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { FakeItsaplan, itsaplanTracker } from "./fakes/itsaplan";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * CDEN-29 follow-up 4: the `CODEDEN_ITSAPLAN_SYNC` switch through the real setup. `GithubService`
 * builds the default registry (with `ItsaplanTracker`) and `TrackerSync` with no injected
 * `syncs`, so the environment variable decides. The default tracker calls the global `fetch`,
 * which the test points at the fake itsaplan.
 */
describe("itsaplan issue sync switch (default setup)", () => {
  let env: GithubEnv;
  let fake: FakeItsaplan;
  let project: Project;

  beforeEach(async () => {
    env = createGithubEnv();
    fake = new FakeItsaplan();
    fake.addIssue({ title: "From itsaplan", author: "ann" });
    vi.stubGlobal("fetch", fake.fetch);
    await env.secrets.set("itsaplan.token", fake.key);
    project = Project.parse({ ...env.localProject, tracker: itsaplanTracker(fake) });
    env.store.append([{ type: "project.updated", sessionId: null, payload: { project } }]);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    await env.close();
  });

  it("resolves the itsaplan tracker from the default registry", () => {
    expect(env.service.trackers.forProject(project)).toBeInstanceOf(ItsaplanTracker);
  });

  it("syncs itsaplan projects by default", async () => {
    vi.stubEnv("CODEDEN_ITSAPLAN_SYNC", undefined);
    await env.service.trackerSync.syncProject(project.id);
    expect(fake.requests.some((r) => r.startsWith("GET /sync/rev"))).toBe(true);
    const issues = env.service.data.issues(project.id, "all");
    expect(issues.map((i) => [i.key, i.title])).toEqual([["CDEN-1", "From itsaplan"]]);
  });

  it("doesn't call itsaplan when CODEDEN_ITSAPLAN_SYNC=0", async () => {
    vi.stubEnv("CODEDEN_ITSAPLAN_SYNC", "0");
    await env.service.trackerSync.syncProject(project.id);
    expect(fake.requests).toEqual([]);
    expect(env.service.data.issues(project.id, "all")).toEqual([]);
  });
});
