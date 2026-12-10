import { defaultSettings, type GithubIssue, type Project, type Settings } from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GithubStore } from "../src/services/github/store";
import { ProjectService } from "../src/services/projects/project-service";
import { ItsaplanConnection } from "../src/services/trackers/itsaplan/connection";
import { ProjectTrackerService } from "../src/services/trackers/project-tracker";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanTracker } from "./fakes/itsaplan";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * CDEN-121: the issues response of a project whose tracker isn't on the code host (itsaplan)
 * reports that tracker's availability and sync, not GitHub's, and "Sync now" syncs it, also for
 * a local folder. GitHub Issues projects answer exactly as before.
 */

const ts = "2026-11-07T10:00:00.000Z";

let env: GithubEnv;
let fake: FakeItsaplan;
let trackers: ProjectTrackerService;
let realFetch: typeof fetch;

const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.origin !== FAKE_ITSAPLAN_URL) return new Response("{}", { status: 404 });
  return fake.fetch(url.toString(), init);
};

function settings(): Settings {
  const defaults = defaultSettings();
  const itsaplan = { ...defaults.integrations.itsaplan, baseUrl: env.itsaplanBaseUrl };
  return { ...defaults, integrations: { ...defaults.integrations, itsaplan } };
}

beforeEach(async () => {
  fake = new FakeItsaplan();
  realFetch = globalThis.fetch;
  globalThis.fetch = fakeFetch;
  // As container.ts wires it (CDEN-136).
  env = createGithubEnv({ trackerAvailability: (project) => trackers.issuesAvailability(project) });
  await env.secrets.set("itsaplan.token", fake.key);
  const projects = new ProjectService({
    db: env.db.db,
    store: env.store,
    exec: async () => ({ code: 0, stdout: "", stderr: "" }) as never,
    projectsDir: env.dir,
  });
  const itsaplan = new ItsaplanConnection({
    secrets: env.secrets,
    settings: { get: settings, update: () => settings() },
    store: env.store,
    projects: () => projects.list({ includeArchived: true }),
    fetch: fakeFetch,
  });
  trackers = new ProjectTrackerService({
    projects,
    store: env.store,
    trackers: env.service.trackers,
    itsaplan,
    db: env.db.db,
  });
});

afterEach(async () => {
  globalThis.fetch = realFetch;
  await env.close();
});

function onItsaplan(project: Project): string {
  const next = { ...project, tracker: itsaplanTracker(fake), updatedAt: ts };
  env.store.append([{ type: "project.updated", sessionId: null, payload: { project: next } }]);
  return project.id;
}

/** `gh` has no token: GitHub reads as not connected. */
function signOutOfGithub() {
  env.ghTokens = [""];
}

describe("issues response and sync now for a tracker off the code host (CDEN-121)", () => {
  it("a local folder on itsaplan reports itsaplan's state and syncs on demand, with gh signed out", async () => {
    signOutOfGithub();
    fake.addIssue({ title: "Plan issue", author: "ann" });
    const id = onItsaplan(env.localProject);

    const before = await env.service.issuesResponse(id, "open", 100);
    expect(before.connection).toEqual({
      connected: true,
      source: null,
      login: null,
      message: null,
    });
    expect(before.availability).toEqual({ state: "ready" });
    expect(before.sync).toMatchObject({ projectId: id, lastSyncAt: null, lastError: null });

    // No 409 for a local project: the tracker syncs.
    await env.service.syncNow(id);
    const after = await env.service.issuesResponse(id, "open", 100);
    expect(after.issues.map((i) => i.title)).toEqual(["Plan issue"]);
    expect(after.sync?.lastSyncAt).not.toBeNull();
    expect(after.sync?.lastError).toBeNull();
    // GitHub's sync state was never touched.
    expect(env.service.sync.status(id).lastSyncAt).toBeNull();
  });

  it("reports an unusable itsaplan as not connected, and a failed sync now as its own error", async () => {
    const id = onItsaplan(env.localProject);
    env.itsaplanBaseUrl = null;

    const res = await env.service.issuesResponse(id, "open", 100);
    expect(res.availability).toMatchObject({
      state: "unavailable",
      reason: "itsaplan_not_connected",
    });
    expect(res.connection).toMatchObject({ connected: false, source: null, login: null });
    expect(res.connection.message).toContain("itsaplan is not connected");

    await expect(env.service.syncNow(id)).rejects.toThrow();
    // The first sync's failure is recorded, so the response shows it.
    const failed = await env.service.issuesResponse(id, "open", 100);
    expect(failed.sync?.lastError).toBeTruthy();
    expect(failed.sync?.lastSyncAt).not.toBeNull();
  });

  it("a GitHub project on itsaplan: sync now polls GitHub and syncs itsaplan; the response is itsaplan's", async () => {
    fake.addIssue({ title: "Plan issue", author: "ann" });
    env.gh.addPr("codeden/fix", { body: "Work" });
    const id = onItsaplan(env.githubProject);

    await env.service.syncNow(id);
    expect(env.service.listPrs(id).map((p) => p.number)).toHaveLength(1);
    const res = await env.service.issuesResponse(id, "open", 100);
    expect(res.issues.map((i) => i.title)).toEqual(["Plan issue"]);
    expect(res.connection).toEqual({ connected: true, source: null, login: null, message: null });
    expect(res.sync?.lastSyncAt).not.toBeNull();
    expect(res.sync).toEqual(env.service.trackerSync.status(id));
  });

  // CDEN-137: tracker sync status reports lastSyncAt/lastError only for a state saved by the project's current tracker kind.
  it("hides the sync state saved for GitHub once the project is on itsaplan", () => {
    const id = onItsaplan(env.githubProject);
    new GithubStore(env.db.db).saveTrackerState(id, {
      tracker: "github",
      cursor: null,
      baselineAt: null,
      lastSyncAt: ts,
      lastError: "boom",
    });
    expect(env.service.trackerSync.status(id)).toMatchObject({ lastSyncAt: null, lastError: null });
  });

  it("GitHub Issues projects keep GitHub's connection, sync and sync now", async () => {
    env.gh.addIssue({ title: "Bug" });
    const id = env.githubProject.id;
    await env.service.syncNow(id);
    const res = await env.service.issuesResponse(id, "open", 100);
    expect(res.connection).toMatchObject({ connected: true, source: "gh", login: "octo" });
    expect(res.sync).toEqual(env.service.sync.status(id));
    expect(res.sync?.lastSyncAt).not.toBeNull();
    expect(res.issues.map((i) => i.title)).toEqual(["Bug"]);
    expect(res.availability).toEqual({ state: "ready" });
  });

  it("sync now answers the tracker's own sync status for an itsaplan project (CDEN-146)", async () => {
    signOutOfGithub();
    fake.addIssue({ title: "Plan issue", author: "ann" });
    const id = onItsaplan(env.localProject);
    await env.service.syncNow(id);
    expect(env.service.syncStatus(id)).toEqual(env.service.trackerSync.status(id));
    expect(env.service.syncStatus(id).lastSyncAt).not.toBeNull();
    expect(env.service.sync.status(id).lastSyncAt).toBeNull();
    // A GitHub project without an itsaplan tracker keeps GitHub's sync status.
    const gh = env.githubProject.id;
    expect(env.service.syncStatus(gh)).toEqual(env.service.sync.status(gh));
  });

  it("carries each issue's initiative and filters by it (CDEN-68)", async () => {
    const plan = fake.addIssue({ title: "Plan issue", author: "ann" });
    fake.addIssue({ title: "Loose issue", author: "ann" });
    const billing = fake.addIssue({ title: "Billing issue", author: "ann" });
    fake.touch(plan.id, (i) => (i.initiative = { id: 2, title: "Pluggable trackers" }));
    fake.touch(billing.id, (i) => (i.initiative = { id: 3, title: "Billing" }));
    const id = onItsaplan(env.localProject);
    await env.service.syncNow(id);

    const all = await env.service.issuesResponse(id, "open", 100);
    const initiativeOf = Object.fromEntries(all.issues.map((i) => [i.title, i.initiative]));
    expect(initiativeOf).toEqual({
      "Plan issue": "Pluggable trackers",
      // No initiative: absent from the JSON the Issues tab reads.
      "Loose issue": undefined,
      "Billing issue": "Billing",
    });

    // The sync keeps the initiative's id beside its title; the filter takes the id (CDEN-302).
    const idOf = Object.fromEntries(all.issues.map((i) => [i.title, i.initiativeId]));
    expect(idOf).toEqual({ "Plan issue": "2", "Loose issue": undefined, "Billing issue": "3" });
    const only = await env.service.issuesResponse(id, "open", 100, "2");
    expect(only.issues.map((i) => i.title)).toEqual(["Plan issue"]);
    expect(
      (await env.service.issuesResponse(id, "open", 100, "Pluggable trackers")).issues,
    ).toEqual([]);
    const tracker = env.service.trackers.forProject({ tracker: itsaplanTracker(fake) });
    expect(tracker?.capabilities.initiatives).toBe(true);
  });

  it("keeps same-titled initiatives apart and a renamed one together (CDEN-302)", async () => {
    const a = fake.addIssue({ title: "A", author: "ann" });
    const b = fake.addIssue({ title: "B", author: "ann" });
    const c = fake.addIssue({ title: "C", author: "ann" });
    fake.touch(a.id, (i) => (i.initiative = { id: 7, title: "Roadmap" }));
    fake.touch(b.id, (i) => (i.initiative = { id: 7, title: "Roadmap" }));
    fake.touch(c.id, (i) => (i.initiative = { id: 8, title: "Roadmap" }));
    const id = onItsaplan(env.localProject);
    await env.service.syncNow(id);
    const titles = async (key: string) =>
      (await env.service.issuesResponse(id, "open", 100, key)).issues.map((i) => i.title).sort();
    expect(await titles("7")).toEqual(["A", "B"]);
    expect(await titles("8")).toEqual(["C"]);

    // Renamed in itsaplan, which re-reads only A here: B takes the new title too.
    fake.touch(a.id, (i) => (i.initiative = { id: 7, title: "Roadmap 2027" }));
    await env.service.syncNow(id);
    const all = (await env.service.issuesResponse(id, "open", 100)).issues;
    const named = Object.fromEntries(all.map((i) => [i.title, [i.initiativeId, i.initiative]]));
    expect(named).toEqual({
      A: ["7", "Roadmap 2027"],
      B: ["7", "Roadmap 2027"],
      C: ["8", "Roadmap"],
    });
    expect(await titles("7")).toEqual(["A", "B"]);
  });

  it("GitHub Issues carry no initiative and match no initiative filter (CDEN-68, NFR-3)", async () => {
    env.gh.addIssue({ title: "Bug" });
    const id = env.githubProject.id;
    await env.service.syncNow(id);
    const res = await env.service.issuesResponse(id, "open", 100);
    expect(res.issues.map((i) => i.title)).toEqual(["Bug"]);
    expect(res.issues[0]?.initiative).toBeUndefined();
    expect((await env.service.issuesResponse(id, "open", 100, "Bug")).issues).toEqual([]);
    const caps = env.service.trackers.forProject(env.githubProject)?.capabilities;
    expect(caps?.initiatives ?? false).toBe(false);
  });

  it("a project saved by a bare key answers without asking itsaplan for its projects (CDEN-136)", async () => {
    const id = onItsaplan(env.localProject);
    // Saved by its bare key: GET /tracker would ask itsaplan who else uses it (CDEN-117).
    expect(itsaplanTracker(fake)).not.toHaveProperty("projectRef");
    const res = await env.service.issuesResponse(id, "open", 100);
    expect(res.availability).toEqual({ state: "ready" });
    expect(fake.requests.filter((r) => /^GET \/projects(\?|$)/.test(r))).toEqual([]);
  });

  it("a local folder without a tracker still answers 409 not_a_github_project", async () => {
    await expect(env.service.syncNow(env.localProject.id)).rejects.toMatchObject({
      status: 409,
      code: "not_a_github_project",
    });
    const res = await env.service.issuesResponse(env.localProject.id, "open", 100);
    expect(res).toMatchObject({ connection: { connected: false }, sync: null, issues: [] });
  });
});

describe("the issues response names only open blockers (CDEN-175)", () => {
  function issue(number: number, state: "open" | "closed", blockedBy?: string[]): GithubIssue {
    const id = env.githubProject.id;
    return {
      projectId: id,
      tracker: "github",
      number,
      key: `#${number}`,
      title: `Issue ${number}`,
      state,
      url: `https://github.com/acme/widgets/issues/${number}`,
      labels: [],
      author: "ann",
      body: "",
      comments: 0,
      createdAt: ts,
      updatedAt: ts,
      closedAt: state === "closed" ? ts : null,
      sessionIds: [],
      blockedBy,
    };
  }

  it("drops closed blockers from the served list and keeps open and unknown ones", async () => {
    const id = env.githubProject.id;
    const issues = [
      issue(1, "closed"),
      issue(2, "open"),
      issue(3, "open", ["#1"]),
      issue(4, "open", ["#1", "#2"]),
      issue(5, "open", ["#99"]),
    ];
    env.store.append(
      issues.map((i) => ({
        type: "issue.opened" as const,
        sessionId: null,
        payload: { issue: i },
      })),
    );

    const res = await env.service.issuesResponse(id, "all", 100);
    const blockers = Object.fromEntries(res.issues.map((i) => [i.key, i.blockedBy ?? null]));
    expect(blockers).toMatchObject({ "#3": [], "#4": ["#2"], "#5": ["#99"] });
    // The store keeps the full list for the scheduler and lifecycle events.
    expect(env.service.data.issue(id, 4)?.blockedBy).toEqual(["#1", "#2"]);
  });
});
