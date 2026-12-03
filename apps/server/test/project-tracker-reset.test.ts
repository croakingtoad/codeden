import { defaultSettings, type GithubIssue, type Settings } from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectService } from "../src/services/projects/project-service";
import { ItsaplanConnection } from "../src/services/trackers/itsaplan/connection";
import { ProjectTrackerService } from "../src/services/trackers/project-tracker";
import { FAKE_ITSAPLAN_URL, FakeItsaplan } from "./fakes/itsaplan";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * CDEN-118 (from CDEN-31 QC, FR-S11): `PUT /api/projects/:id/tracker` and the project's synced
 * rows. Switching to no tracker keeps them without a confirmation; moving from one team's project
 * to another team's project with the same key drops the old rows once confirmed.
 */

const ts = "2026-11-07T10:00:00.000Z";

let env: GithubEnv;
let fake: FakeItsaplan;
let service: ProjectTrackerService;
let projects: ProjectService;
/** Extra projects `GET /projects` lists besides the fake's own (ref `team.<key>`). */
let extraProjects: Array<{ key: string; ref: string }>;
let realFetch: typeof fetch;

function settings(): Settings {
  const defaults = defaultSettings();
  const itsaplan = { ...defaults.integrations.itsaplan, baseUrl: env.itsaplanBaseUrl };
  return { ...defaults, integrations: { ...defaults.integrations, itsaplan } };
}

const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.origin !== FAKE_ITSAPLAN_URL) return new Response("{}", { status: 404 });
  // itsaplan names a project by its key or its ref in `/projects/{projectKey}` routes.
  url.pathname = url.pathname.replace(
    `/projects/team.${fake.projectKey}`,
    `/projects/${fake.projectKey}`,
  );
  const response = await fake.fetch(url.toString(), init);
  if (url.pathname !== "/projects" || !response.ok) return response;
  const listed = (await response.json()) as Array<Record<string, unknown>>;
  const extra = extraProjects.map((p) => ({ ...listed[0], ...p, name: p.key }));
  return Response.json([...listed, ...extra]);
};

beforeEach(async () => {
  env = createGithubEnv();
  fake = new FakeItsaplan();
  extraProjects = [];
  realFetch = globalThis.fetch;
  globalThis.fetch = fakeFetch;
  await env.secrets.set("itsaplan.token", fake.key);
  projects = new ProjectService({
    db: env.db.db,
    store: env.store,
    exec: async () => ({ code: 0, stdout: "", stderr: "" }) as never,
    projectsDir: env.dir,
  });
  const connection = new ItsaplanConnection({
    secrets: env.secrets,
    settings: { get: settings, update: () => settings() },
    store: env.store,
    projects: () => projects.list({ includeArchived: true }),
    fetch: fakeFetch,
  });
  service = new ProjectTrackerService({
    projects,
    store: env.store,
    trackers: env.service.trackers,
    itsaplan: connection,
    db: env.db.db,
  });
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  await env.close();
});

function seedGithubIssue(projectId: string) {
  const issue: GithubIssue = {
    projectId,
    tracker: "github",
    number: 1,
    key: "#1",
    title: "GitHub issue",
    state: "open",
    url: "https://github.com/acme/widgets/issues/1",
    labels: [],
    author: null,
    body: null,
    comments: 0,
    createdAt: null,
    updatedAt: ts,
    closedAt: null,
    sessionIds: [],
  };
  env.store.append([
    { type: "github.synced", sessionId: null, payload: { projectId, issues: [issue], prs: [] } },
  ]);
}

const issueTitles = (projectId: string) =>
  env.service.data.issues(projectId, "all").map((i) => i.title);

describe("switching a project's tracker to none (CDEN-118, FR-S11)", () => {
  it("keeps the GitHub rows without a confirmation", async () => {
    const id = env.githubProject.id;
    seedGithubIssue(id);

    const saved = await service.set(id, { tracker: null, confirmReset: false });

    expect(saved.reset).toBe(false);
    expect(projects.get(id).tracker).toBeNull();
    expect(issueTitles(id)).toEqual(["GitHub issue"]);
  });

  it("keeps the itsaplan rows without a confirmation", async () => {
    fake.addIssue({ title: "Plan item", author: "ann" });
    const id = env.localProject.id;
    await service.set(id, {
      tracker: { kind: "itsaplan", projectKey: fake.projectKey },
      confirmReset: true,
    });
    await env.service.trackerSync.syncProject(id);
    expect(issueTitles(id)).toEqual(["Plan item"]);

    const saved = await service.set(id, { tracker: null, confirmReset: false });

    expect(saved.reset).toBe(false);
    expect(projects.get(id).tracker).toBeNull();
    expect(issueTitles(id)).toEqual(["Plan item"]);
  });
});

describe("moving to another team's project with the same key (CDEN-118)", () => {
  it("team.KEY to ops.KEY, confirmed, drops the old team's rows", async () => {
    fake.addIssue({ title: "Team's issue", author: "ann" });
    const key = fake.projectKey;
    extraProjects = [{ key, ref: `ops.${key}` }];
    const id = env.localProject.id;
    await service.set(id, {
      tracker: { kind: "itsaplan", projectKey: `team.${key}` },
      confirmReset: true,
    });
    await env.service.trackerSync.syncProject(id);
    expect(issueTitles(id)).toEqual(["Team's issue"]);

    const tracker = { kind: "itsaplan" as const, projectKey: `ops.${key}` };
    await expect(service.set(id, { tracker, confirmReset: false })).rejects.toMatchObject({
      status: 409,
      code: "tracker_reset_required",
    });
    expect(issueTitles(id)).toEqual(["Team's issue"]);

    const moved = await service.set(id, { tracker, confirmReset: true });

    expect(moved.reset).toBe(true);
    expect(moved.tracker).toMatchObject({ projectKey: key, projectRef: `ops.${key}` });
    expect(projects.get(id).tracker).toMatchObject({ projectRef: `ops.${key}` });
    expect(issueTitles(id)).toEqual([]);
  });
});
