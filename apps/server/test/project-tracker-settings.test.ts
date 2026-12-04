import { join } from "node:path";
import {
  defaultSettings,
  type GithubIssue,
  Project,
  ProjectTrackerResponse,
  type RawEventEnvelope,
  type Settings,
} from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import { GithubStore } from "../src/services/github/store";
import { ProjectService } from "../src/services/projects/project-service";
import { GITHUB_CAPABILITIES } from "../src/services/trackers/github/tracker";
import { ItsaplanConnection } from "../src/services/trackers/itsaplan/connection";
import { ITSAPLAN_CAPABILITIES } from "../src/services/trackers/itsaplan/tracker";
import { ProjectTrackerService } from "../src/services/trackers/project-tracker";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanTracker } from "./fakes/itsaplan";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * CDEN-31 (FR-U1, FR-S11): Project settings → Issue tracker. A change of tracker source resets
 * the project's synced rows only once confirmed; other options save without a reset; the itsaplan
 * URL always comes from Settings → Integrations, and projects follow it when it changes.
 */

const OTHER_URL = "https://other.test";
const ts = "2026-11-07T10:00:00.000Z";

let env: GithubEnv;
let fake: FakeItsaplan;
let service: ProjectTrackerService;
let projects: ProjectService;
let connection: ItsaplanConnection;
/** Extra projects `GET /projects` lists besides the fake's own (ref `team.<key>`). */
let extraProjects: Array<{ key: string; ref: string }>;
/** Paths of every itsaplan request, as sent. */
let sentPaths: string[];
let realFetch: typeof fetch;

function settings(): Settings {
  const defaults = defaultSettings();
  const itsaplan = { ...defaults.integrations.itsaplan, baseUrl: env.itsaplanBaseUrl };
  return { ...defaults, integrations: { ...defaults.integrations, itsaplan } };
}

const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.origin !== FAKE_ITSAPLAN_URL && url.origin !== OTHER_URL) {
    return new Response("{}", { status: 404 });
  }
  sentPaths.push(url.pathname);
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
  sentPaths = [];
  realFetch = globalThis.fetch;
  globalThis.fetch = fakeFetch;
  await env.secrets.set("itsaplan.token", fake.key);
  projects = new ProjectService({
    db: env.db.db,
    store: env.store,
    exec: async () => ({ code: 0, stdout: "", stderr: "" }) as never,
    projectsDir: env.dir,
  });
  connection = new ItsaplanConnection({
    secrets: env.secrets,
    settings: {
      get: settings,
      update: (patch) => {
        env.itsaplanBaseUrl = patch.integrations?.itsaplan?.baseUrl ?? env.itsaplanBaseUrl;
        return settings();
      },
    },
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

describe("PUT /api/projects/:id/tracker (CDEN-31)", () => {
  it("changing the tracker needs confirming, then resets the old tracker's rows", async () => {
    const id = env.githubProject.id;
    seedGithubIssue(id);
    const choice = { kind: "itsaplan" as const, projectKey: fake.projectKey };

    await expect(service.set(id, { tracker: choice, confirmReset: false })).rejects.toMatchObject({
      status: 409,
      code: "tracker_reset_required",
    });
    expect(projects.get(id).tracker).toEqual({ kind: "github" });
    expect(issueTitles(id)).toEqual(["GitHub issue"]);

    const saved = await service.set(id, { tracker: choice, confirmReset: true });
    expect(saved).toMatchObject({ reset: true, availability: { state: "ready" } });
    // The URL is the integration's, the identity the saved key's account.
    expect(saved.tracker).toMatchObject({
      kind: "itsaplan",
      baseUrl: FAKE_ITSAPLAN_URL,
      projectKey: fake.projectKey,
      identity: { itsaplanUserId: fake.viewer.userId, username: fake.viewer.username },
      missingLabels: "create",
      workAheadOfPhase: false,
      advancePhasesAutomatically: false,
    });
    expect(issueTitles(id)).toEqual([]);
    expect(new GithubStore(env.db.db).syncState(id)).toMatchObject({ baselineAt: null });
  });

  it("changing the itsaplan project key resets; other options save without a reset", async () => {
    fake.addIssue({ title: "From the first project", author: "ann" });
    extraProjects = [{ key: "OTHER", ref: "team.OTHER" }];
    const id = env.localProject.id;
    await service.set(id, {
      tracker: { kind: "itsaplan", projectKey: fake.projectKey },
      confirmReset: true,
    });
    await env.service.trackerSync.syncProject(id);
    expect(issueTitles(id)).toEqual(["From the first project"]);

    // Options only: saved at once, rows kept, no confirmation needed.
    const options = await service.set(id, {
      tracker: {
        kind: "itsaplan",
        projectKey: fake.projectKey,
        missingLabels: "skip",
        typeOverrides: { Story: "feature" },
        workAheadOfPhase: true,
        advancePhasesAutomatically: true,
      },
      confirmReset: false,
    });
    expect(options.reset).toBe(false);
    expect(projects.get(id).tracker).toMatchObject({
      missingLabels: "skip",
      typeOverrides: { Story: "feature" },
      workAheadOfPhase: true,
      advancePhasesAutomatically: true,
    });
    expect(issueTitles(id)).toEqual(["From the first project"]);

    // Another project key: confirmed, it drops every row of the old project; options carry over.
    const tracker = { kind: "itsaplan" as const, projectKey: "OTHER" };
    await expect(service.set(id, { tracker, confirmReset: false })).rejects.toMatchObject({
      code: "tracker_reset_required",
    });
    const moved = await service.set(id, { tracker, confirmReset: true });
    expect(moved.reset).toBe(true);
    expect(moved.tracker).toMatchObject({ projectKey: "OTHER", missingLabels: "skip" });
    expect(issueTitles(id)).toEqual([]);
  });

  it("a local-only project can use itsaplan and gets its issues", async () => {
    fake.addIssue({ title: "Plan item", author: "ann" });
    const id = env.localProject.id;
    expect(projects.get(id)).toMatchObject({ kind: "local", tracker: null });
    expect((await service.get(id)).availability).toEqual({ state: "none" });

    const saved = await service.set(id, {
      tracker: { kind: "itsaplan", projectKey: fake.projectKey },
      confirmReset: true,
    });
    expect(saved.project).toMatchObject({ kind: "local", tracker: { kind: "itsaplan" } });
    await env.service.trackerSync.syncProject(id);
    expect(issueTitles(id)).toEqual(["Plan item"]);
  });

  it("refuses what can't work: GitHub Issues without GitHub, an unknown key, no connection", async () => {
    const local = env.localProject.id;
    await expect(
      service.set(local, { tracker: { kind: "github" }, confirmReset: true }),
    ).rejects.toMatchObject({ status: 400, code: "tracker_needs_github" });
    await expect(
      service.set(local, { tracker: { kind: "itsaplan", projectKey: "NOPE" }, confirmReset: true }),
    ).rejects.toMatchObject({ status: 422, code: "itsaplan_project_not_found" });
    await env.secrets.delete("itsaplan.token");
    await expect(
      service.set(local, {
        tracker: { kind: "itsaplan", projectKey: fake.projectKey },
        confirmReset: true,
      }),
    ).rejects.toMatchObject({ status: 409, code: "itsaplan_not_connected" });
    expect(projects.get(local).tracker).toBeNull();
  });
});

describe("GET /api/projects/:id/tracker availability (CDEN-31, from CDEN-11 QC)", () => {
  async function onItsaplan() {
    const id = env.localProject.id;
    await service.set(id, {
      tracker: { kind: "itsaplan", projectKey: fake.projectKey },
      confirmReset: true,
    });
    return id;
  }

  it("reports a missing adapter instead of an empty project", async () => {
    const id = await onItsaplan();
    const noAdapter = new ProjectTrackerService({
      projects,
      store: env.store,
      trackers: new TrackerRegistry([]),
      itsaplan: connection,
      db: env.db.db,
    });
    expect((await noAdapter.get(id)).availability).toMatchObject({
      state: "unavailable",
      reason: "adapter_missing",
    });
    expect((await noAdapter.get(id)).capabilities).toBeNull();
  });

  it("sends the registered tracker's capabilities with the tracker (CDEN-185, FR-S2)", async () => {
    const github = await service.get(env.githubProject.id);
    expect(github.capabilities).toEqual(GITHUB_CAPABILITIES);
    // NFR-3: GitHub Issues has none of the lifecycle capabilities.
    expect(github.capabilities).toMatchObject({ dependencies: false, hierarchy: 0 });
    expect(github.capabilities?.statusColumns ?? false).toBe(false);

    const id = await onItsaplan();
    const itsaplan = await service.get(id);
    expect(itsaplan.capabilities).toEqual(ITSAPLAN_CAPABILITIES);
    expect(itsaplan.capabilities).toMatchObject({ statusColumns: true, dependencies: true });
    expect(itsaplan.capabilities?.hierarchy).toBeGreaterThan(0);
    // The JSON the web parses carries them too.
    expect(ProjectTrackerResponse.parse(JSON.parse(JSON.stringify(itsaplan)))).toEqual(itsaplan);
  });

  it("reports a disconnected integration and a URL that isn't the connected one", async () => {
    const id = await onItsaplan();
    expect((await service.get(id)).availability).toEqual({ state: "ready" });

    env.itsaplanBaseUrl = OTHER_URL;
    expect((await service.get(id)).availability).toMatchObject({
      state: "unavailable",
      reason: "itsaplan_url_mismatch",
    });

    env.itsaplanBaseUrl = FAKE_ITSAPLAN_URL;
    await env.secrets.delete("itsaplan.token");
    expect((await service.get(id)).availability).toMatchObject({
      state: "unavailable",
      reason: "itsaplan_not_connected",
    });
  });
});

describe("the itsaplan URL comes from Settings → Integrations (CDEN-108 rule)", () => {
  it("saving another URL moves every itsaplan project to it and resets their rows", async () => {
    fake.addIssue({ title: "Old server's issue", author: "ann" });
    const id = env.localProject.id;
    await service.set(id, {
      tracker: { kind: "itsaplan", projectKey: fake.projectKey },
      confirmReset: true,
    });
    await env.service.trackerSync.syncProject(id);
    expect(issueTitles(id)).toEqual(["Old server's issue"]);
    // A GitHub project stays on GitHub Issues.
    const github = projects.get(env.githubProject.id);

    await connection.save({ baseUrl: OTHER_URL, key: fake.key });

    expect(projects.get(id).tracker).toMatchObject({ kind: "itsaplan", baseUrl: OTHER_URL });
    expect(issueTitles(id)).toEqual([]);
    expect(projects.get(env.githubProject.id)).toEqual(github);
    expect((await service.get(id)).availability).toEqual({ state: "ready" });
  });

  it("saving the same URL again (a new key) touches no project", async () => {
    const id = env.localProject.id;
    await service.set(id, {
      tracker: { kind: "itsaplan", projectKey: fake.projectKey },
      confirmReset: true,
    });
    const before = projects.get(id);
    await connection.save({ baseUrl: `${FAKE_ITSAPLAN_URL}/`, key: fake.key });
    expect(projects.get(id)).toEqual(before);
  });
});

describe("a project key several teams use (CDEN-31)", () => {
  it("refuses the bare key, takes the ref, and the adapter sends the ref", async () => {
    fake.addIssue({ title: "Team's issue", author: "ann" });
    const key = fake.projectKey;
    extraProjects = [{ key, ref: `ops.${key}` }];
    const id = env.localProject.id;

    await expect(
      service.set(id, { tracker: { kind: "itsaplan", projectKey: key }, confirmReset: true }),
    ).rejects.toMatchObject({ status: 409, code: "itsaplan_project_ambiguous" });
    expect(projects.get(id).tracker).toBeNull();

    const saved = await service.set(id, {
      tracker: { kind: "itsaplan", projectKey: `team.${key}` },
      confirmReset: true,
    });
    expect(saved.tracker).toMatchObject({ projectKey: key, projectRef: `team.${key}` });

    sentPaths = [];
    await env.service.trackerSync.syncProject(id);
    expect(issueTitles(id)).toEqual(["Team's issue"]);
    // Issue keys stay `KEY-n`; every project request names the team's project.
    expect(env.service.data.issues(id, "all").map((i) => i.key)).toEqual([`${key}-1`]);
    const projectPaths = sentPaths.filter((p) => p.startsWith("/projects/"));
    expect(projectPaths.length).toBeGreaterThan(0);
    expect(projectPaths.every((p) => p.startsWith(`/projects/team.${key}`))).toBe(true);

    // The other team's project with the same key is another source: confirmed reset.
    await expect(
      service.set(id, {
        tracker: { kind: "itsaplan", projectKey: `ops.${key}` },
        confirmReset: false,
      }),
    ).rejects.toMatchObject({ code: "tracker_reset_required" });
  });

  it("a unique key stays bare, so re-saving a tracker saved before refs needs no reset", async () => {
    const id = env.localProject.id;
    const old = { ...env.localProject, tracker: itsaplanTracker(fake), updatedAt: ts };
    env.store.append([{ type: "project.updated", sessionId: null, payload: { project: old } }]);

    const saved = await service.set(id, {
      tracker: { kind: "itsaplan", projectKey: `team.${fake.projectKey}`, missingLabels: "skip" },
      confirmReset: false,
    });
    expect(saved.reset).toBe(false);
    expect(saved.tracker).not.toHaveProperty("projectRef");
  });
});

describe("a bare key that another team starts using (CDEN-117)", () => {
  /** A local project on itsaplan by a unique key (stored bare), synced once. */
  async function onBareKey() {
    fake.addIssue({ title: "Team's issue", author: "ann" });
    const id = env.localProject.id;
    await service.set(id, {
      tracker: { kind: "itsaplan", projectKey: fake.projectKey },
      confirmReset: true,
    });
    expect(projects.get(id).tracker).not.toHaveProperty("projectRef");
    await env.service.trackerSync.syncProject(id);
    expect(issueTitles(id)).toEqual(["Team's issue"]);
    return id;
  }

  it("reports the tracker as ambiguous instead of ready", async () => {
    const id = await onBareKey();
    expect((await service.get(id)).availability).toEqual({ state: "ready" });

    const key = fake.projectKey;
    extraProjects = [{ key, ref: `ops.${key}` }];
    const { availability } = await service.get(id);
    expect(availability).toMatchObject({
      state: "unavailable",
      reason: "itsaplan_project_ambiguous",
    });
    expect(availability.state === "unavailable" && availability.message).toContain(`team.${key}`);
    expect(availability.state === "unavailable" && availability.message).toContain(`ops.${key}`);
    // A GitHub project and a project saved by its ref stay ready.
    expect((await service.get(env.githubProject.id)).availability).toEqual({ state: "ready" });
    await service.set(id, {
      tracker: { kind: "itsaplan", projectKey: `team.${key}` },
      confirmReset: false,
    });
    expect((await service.get(id)).availability).toEqual({ state: "ready" });
  });

  it("re-picking the same project by its ref keeps its rows, stores the ref and syncs on", async () => {
    const id = await onBareKey();
    const key = fake.projectKey;
    extraProjects = [
      { key, ref: `ops.${key}` },
      { key: "OTHER", ref: "team.OTHER" },
    ];

    const saved = await service.set(id, {
      tracker: { kind: "itsaplan", projectKey: `team.${key}` },
      confirmReset: false,
    });
    expect(saved).toMatchObject({ reset: false, availability: { state: "ready" } });
    expect(projects.get(id).tracker).toMatchObject({ projectKey: key, projectRef: `team.${key}` });
    expect(issueTitles(id)).toEqual(["Team's issue"]);

    // The next sync goes on from there, naming the project by its ref.
    fake.addIssue({ title: "Newer issue", author: "ann" });
    sentPaths = [];
    await env.service.trackerSync.syncProject(id);
    expect(issueTitles(id).sort()).toEqual(["Newer issue", "Team's issue"]);
    const projectPaths = sentPaths.filter((p) => p.startsWith("/projects/"));
    expect(projectPaths.length).toBeGreaterThan(0);
    expect(projectPaths.every((p) => p.startsWith(`/projects/team.${key}`))).toBe(true);

    // Once the ref is stored, the other team's project is another source; so is another key.
    for (const projectKey of [`ops.${key}`, "OTHER"]) {
      await expect(
        service.set(id, { tracker: { kind: "itsaplan", projectKey }, confirmReset: false }),
      ).rejects.toMatchObject({ status: 409, code: "tracker_reset_required" });
    }
    expect(issueTitles(id).sort()).toEqual(["Newer issue", "Team's issue"]);
  });

  it("a bare key still resets when another key is picked", async () => {
    const id = await onBareKey();
    extraProjects = [{ key: "OTHER", ref: "team.OTHER" }];
    await expect(
      service.set(id, { tracker: { kind: "itsaplan", projectKey: "OTHER" }, confirmReset: false }),
    ).rejects.toMatchObject({ status: 409, code: "tracker_reset_required" });
    expect(issueTitles(id)).toEqual(["Team's issue"]);
  });

  it("the other team's project with the same key is another source: it needs confirming", async () => {
    const id = await onBareKey();
    const key = fake.projectKey;
    extraProjects = [{ key, ref: `ops.${key}` }];
    // The synced issues link to team `team`, so `ops.KEY` is not the project they came from.
    expect(issueTitles(id)).toEqual(["Team's issue"]);
    await expect(
      service.set(id, {
        tracker: { kind: "itsaplan", projectKey: `ops.${key}` },
        confirmReset: false,
      }),
    ).rejects.toMatchObject({ status: 409, code: "tracker_reset_required" });
    expect(projects.get(id).tracker).not.toHaveProperty("projectRef");
    expect(issueTitles(id)).toEqual(["Team's issue"]);

    // The projector applies the same rule: appended directly, it still resets the rows.
    const ops = {
      ...projects.get(id),
      tracker: { ...itsaplanTracker(fake), projectRef: `ops.${key}` },
    };
    env.store.append([{ type: "project.updated", sessionId: null, payload: { project: ops } }]);
    expect(issueTitles(id)).toEqual([]);
  });

  it("with no issues synced, re-picking by the ref resets, so no cursor carries over", async () => {
    const id = env.localProject.id;
    await service.set(id, {
      tracker: { kind: "itsaplan", projectKey: fake.projectKey },
      confirmReset: true,
    });
    await env.service.trackerSync.syncProject(id);
    expect(issueTitles(id)).toEqual([]);
    extraProjects = [{ key: fake.projectKey, ref: `ops.${fake.projectKey}` }];
    await expect(
      service.set(id, {
        tracker: { kind: "itsaplan", projectKey: `team.${fake.projectKey}` },
        confirmReset: false,
      }),
    ).rejects.toMatchObject({ code: "tracker_reset_required" });
  });

  it("replays the bare key → ref change without dropping the rows (NFR-1)", async () => {
    const id = await onBareKey();
    const key = fake.projectKey;
    extraProjects = [{ key, ref: `ops.${key}` }];
    await service.set(id, {
      tracker: { kind: "itsaplan", projectKey: `team.${key}` },
      confirmReset: false,
    });

    const log: RawEventEnvelope[] = env.store.listAfter(0);
    const replayed = openDatabase(join(env.dir, "replayed-117.db"));
    try {
      new EventStore(replayed.db).append(
        log.map(({ type, sessionId, payload }) => ({ type, sessionId, payload })) as never,
      );
      const titles = new GithubStore(replayed.db).issues(id, "all").map((i) => i.title);
      expect(titles).toEqual(["Team's issue"]);
    } finally {
      replayed.close();
    }
  });
});

describe("replay (NFR-1)", () => {
  it("project events written before the tracker options existed replay unchanged", () => {
    // A tracker as PR B stored it: no typeOverrides or phase toggles.
    const old = { ...env.localProject, tracker: itsaplanTracker(fake), updatedAt: ts };
    const parsed = Project.parse(old);
    expect(parsed.tracker).toEqual(itsaplanTracker(fake));
    env.store.append([{ type: "project.updated", sessionId: null, payload: { project: old } }]);

    const log: RawEventEnvelope[] = env.store.listAfter(0);
    const replayed = openDatabase(join(env.dir, "replayed.db"));
    try {
      new EventStore(replayed.db).append(
        log.map(({ type, sessionId, payload }) => ({ type, sessionId, payload })) as never,
      );
      const again = new ProjectService({
        db: replayed.db,
        store: new EventStore(replayed.db),
        exec: async () => ({ code: 0, stdout: "", stderr: "" }) as never,
        projectsDir: env.dir,
      });
      expect(again.get(env.localProject.id).tracker).toEqual(itsaplanTracker(fake));
      expect(again.get(env.githubProject.id).tracker).toEqual({ kind: "github" });
    } finally {
      replayed.close();
    }
  });
});
