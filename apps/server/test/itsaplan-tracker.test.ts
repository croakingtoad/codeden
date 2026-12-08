import { Project } from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemorySecretStore } from "../src/services/secrets";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import {
  FAKE_ITSAPLAN_URL,
  FakeItsaplan,
  itsaplanProject,
  itsaplanTracker,
} from "./fakes/itsaplan";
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

/**
 * CDEN-270: what `ItsaplanSync` keeps for an itsaplan project (its read, listing, ids, creators) is
 * dropped at the next sync once no live project uses that key. The project read shows it: a key
 * still kept is not read again.
 */
describe("ItsaplanTracker drops what it keeps for a project key no longer used", () => {
  async function setup() {
    const fake = new FakeItsaplan();
    fake.addIssue({ title: "One", author: "ann" });
    const secrets = new MemorySecretStore();
    await secrets.set("itsaplan.token", fake.key);
    const project = { ...itsaplanProject(fake), archivedAt: null } as Project;
    let projects = [project];
    const tracker = new ItsaplanTracker({
      secrets,
      savedBaseUrl: () => FAKE_ITSAPLAN_URL,
      fetch: fake.fetch,
      projects: () => projects,
    });
    const first = await tracker.sync(project, null);
    const reads = () =>
      fake.requests.filter((r) => r === `GET /projects/${fake.projectKey}`).length;
    const use = (next: Project[]) => {
      projects = next;
    };
    return { tracker, project, first, reads, use };
  }

  it("keeps it while the key is in use", async () => {
    const { tracker, project, first, reads } = await setup();
    const before = reads();
    await tracker.sync(project, first.cursor);
    expect(reads()).toBe(before);
  });

  it("drops it when the project switches to another itsaplan project", async () => {
    const { tracker, project, first, reads, use } = await setup();
    const tracker0 = project.tracker as NonNullable<Project["tracker"]> & { kind: "itsaplan" };
    const switched = { ...project, tracker: { ...tracker0, projectKey: "OTHER" } } as Project;
    use([switched]);
    await expect(tracker.sync(switched, null)).rejects.toThrow("Project not found");
    use([project]);
    const before = reads();
    await tracker.sync(project, first.cursor);
    expect(reads()).toBe(before + 1);
  });

  it("drops it when the project is archived", async () => {
    const { tracker, project, first, reads, use } = await setup();
    use([{ ...project, archivedAt: "2026-12-04T00:00:00.000Z" }]);
    const before = reads();
    await tracker.sync(project, first.cursor);
    expect(reads()).toBe(before + 1);
  });

  it("keeps it while another live project on the same URL uses the key (CDEN-273)", async () => {
    const { tracker, project, first, reads, use } = await setup();
    const archived = { ...project, id: "other", archivedAt: "2026-12-04T00:00:00.000Z" } as Project;
    use([archived, project]);
    const before = reads();
    await tracker.sync(project, first.cursor);
    expect(reads()).toBe(before);
  });
});
