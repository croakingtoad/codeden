import { defaultSettings, Project, type Settings } from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { triggerEvents } from "../src/services/automations/event-triggers";
import { ProjectService } from "../src/services/projects/project-service";
import { ItsaplanConnection } from "../src/services/trackers/itsaplan/connection";
import { ProjectTrackerService } from "../src/services/trackers/project-tracker";
import { FakeItsaplan } from "./fakes/itsaplan";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * CDEN-32 (FR-ID2, FR-ID3): the project maps the connected itsaplan agent to its PM or the
 * orchestrator; everything CodeDen writes goes out as that agent; CodeDen knows its own comments
 * by the agent's user id (never a name), with its marker as a second check, and automations never
 * fire on them.
 */

let env: GithubEnv;
let fake: FakeItsaplan;
let projects: ProjectService;
let service: ProjectTrackerService;
/** `METHOD path` and the `x-api-key` of every itsaplan request. */
let sent: Array<{ request: string; key: string | null }>;

function settings(): Settings {
  const defaults = defaultSettings();
  const itsaplan = { ...defaults.integrations.itsaplan, baseUrl: env.itsaplanBaseUrl };
  return { ...defaults, integrations: { ...defaults.integrations, itsaplan } };
}

beforeEach(async () => {
  env = createGithubEnv();
  fake = new FakeItsaplan();
  sent = [];
  const fetch: typeof globalThis.fetch = (input, init) => {
    const url = new URL(String(input));
    sent.push({
      request: `${init?.method ?? "GET"} ${url.pathname}`,
      key: new Headers(init?.headers).get("x-api-key"),
    });
    return fake.fetch(input, init);
  };
  vi.stubGlobal("fetch", fetch);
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
    fetch,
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
  vi.unstubAllGlobals();
  await env.close();
});

const itsaplan = (extra: Record<string, unknown> = {}) => ({
  tracker: { kind: "itsaplan" as const, projectKey: fake.projectKey, ...extra },
  confirmReset: true,
});

describe("identity mapping (FR-ID2)", () => {
  it("maps the saved key's agent as the PM by default; actsAs is set through the API", async () => {
    const id = env.localProject.id;
    const first = await service.set(id, itsaplan());
    expect(first.tracker).toMatchObject({
      identity: { itsaplanUserId: fake.viewer.userId, username: "codeden", actsAs: "pm" },
    });

    await service.set(id, itsaplan({ actsAs: "orchestrator" }));
    expect(projects.get(id).tracker).toMatchObject({ identity: { actsAs: "orchestrator" } });
    // Left out, actsAs keeps the project's value.
    await service.set(id, itsaplan({ missingLabels: "skip" }));
    expect(projects.get(id).tracker).toMatchObject({ identity: { actsAs: "orchestrator" } });
  });

  it("lets one agent serve several projects, each with its own actor", async () => {
    await service.set(env.localProject.id, itsaplan());
    await service.set(env.githubProject.id, itsaplan({ actsAs: "orchestrator" }));
    const identity = (id: string) => {
      const tracker = projects.get(id).tracker;
      return tracker?.kind === "itsaplan" ? tracker.identity : null;
    };
    expect(identity(env.localProject.id)).toEqual({
      itsaplanUserId: fake.viewer.userId,
      username: "codeden",
      actsAs: "pm",
    });
    expect(identity(env.githubProject.id)).toEqual({
      itsaplanUserId: fake.viewer.userId,
      username: "codeden",
      actsAs: "orchestrator",
    });
  });

  it("reads trackers saved before actsAs as the PM (NFR-1)", () => {
    const old = Project.parse({
      ...env.localProject,
      tracker: {
        kind: "itsaplan",
        baseUrl: "https://plan.test",
        projectKey: "CDEN",
        identity: { itsaplanUserId: "u1", username: "codeden" },
        missingLabels: "create",
      },
    });
    expect(old.tracker).toMatchObject({ identity: { actsAs: "pm" } });
  });
});

describe("writes and self-recognition (FR-ID3)", () => {
  async function tracked() {
    fake.addIssue({ title: "Plan it", author: "ann" });
    await service.set(env.localProject.id, itsaplan());
    const project = projects.get(env.localProject.id);
    await env.service.trackerSync.syncProject(project.id);
    const tracker = env.service.trackers.forProject(project);
    if (!tracker) throw new Error("no tracker");
    return { project, tracker, ref: { number: 1, key: `${fake.projectKey}-1` } };
  }

  /** The `issue.commented` triggers of the events appended by one sync. */
  async function triggersOfSync(projectId: string) {
    const before = env.events.length;
    await env.service.trackerSync.syncProject(projectId);
    const batch = env.events.slice(before);
    return { batch, triggers: triggerEvents(batch, () => undefined) };
  }

  it("sends every write with the saved agent key, so the mapped agent is the author", async () => {
    const { project, tracker, ref } = await tracked();
    sent = [];
    await tracker.comment(project, ref, "Breakdown ready");
    const created = await tracker.createIssue(project, { title: "Child", body: "", labels: [] });
    await tracker.setStatus(project, ref, "started");

    const writes = sent.filter((s) => !s.request.startsWith("GET "));
    const issueId = fake.byNumber(1)?.id;
    expect(writes).toEqual([
      { request: `POST /issues/${issueId}/comments`, key: fake.key },
      { request: `POST /projects/${fake.projectKey}/issues`, key: fake.key },
      { request: `PATCH /issues/${issueId}`, key: fake.key },
    ]);

    const identity = project.tracker?.kind === "itsaplan" ? project.tracker.identity : null;
    const comment = fake.entries.find((e) => e.kind === "comment");
    expect(comment).toMatchObject({ actorUserId: identity?.itsaplanUserId });
    // The marker rides along as the second check.
    expect(comment?.body).toBe("Breakdown ready\n\n<!-- codeden -->");
    const createdBy = fake.entries.find(
      (e) => e.action === "created" && e.issueId === fake.byNumber(created.number)?.id,
    );
    expect(createdBy).toMatchObject({ actorUserId: identity?.itsaplanUserId });
  });

  it("never triggers automations on CodeDen's own comment; a person's still does", async () => {
    const { project, tracker, ref } = await tracked();
    const issueId = fake.byNumber(1)?.id ?? 0;

    await tracker.comment(project, ref, "Triage: ready");
    fake.touch(issueId);
    const own = await triggersOfSync(project.id);
    const commented = own.batch.find((e) => e.type === "issue.commented");
    expect(commented?.payload).toMatchObject({
      comments: [{ author: "codeden", body: "Triage: ready", fromCodeden: true }],
    });
    expect(own.triggers.filter((t) => t.event === "issue.commented")).toEqual([]);

    fake.addComment(issueId, "ann", "Please also cover the edge case");
    fake.touch(issueId);
    const human = await triggersOfSync(project.id);
    expect(human.triggers.filter((t) => t.event === "issue.commented")).toMatchObject([
      { author: "ann", vars: { "comment.body": "Please also cover the edge case" } },
    ]);
  });

  it("recognises CodeDen by the agent's user id, not by a display name", async () => {
    // Someone outside the project whose display name is CodeDen's username.
    const impostor = fake.user("mallory");
    impostor.name = "codeden";
    fake.project.assignees = fake.project.assignees.filter((a) => a.userId !== impostor.userId);
    const { project } = await tracked();
    const issueId = fake.byNumber(1)?.id ?? 0;

    fake.addComment(issueId, "mallory", "Ship it");
    fake.touch(issueId);
    const { batch, triggers } = await triggersOfSync(project.id);
    const commented = batch.find((e) => e.type === "issue.commented");
    expect(commented?.payload).toMatchObject({
      comments: [{ author: "codeden", fromCodeden: false }],
    });
    expect(triggers.filter((t) => t.event === "issue.commented")).toHaveLength(1);
  });

  it("takes a comment carrying CodeDen's marker as its own (second check)", async () => {
    const { project } = await tracked();
    const issueId = fake.byNumber(1)?.id ?? 0;
    fake.addComment(issueId, "ann", "Posted for CodeDen\n\n<!-- codeden -->");
    fake.touch(issueId);
    const { batch, triggers } = await triggersOfSync(project.id);
    expect(batch.find((e) => e.type === "issue.commented")?.payload).toMatchObject({
      comments: [{ author: "ann", body: "Posted for CodeDen", fromCodeden: true }],
    });
    expect(triggers.filter((t) => t.event === "issue.commented")).toEqual([]);
  });
});

describe("GitHub projects (parity)", () => {
  it("keep GitHub Issues with no itsaplan identity and send itsaplan nothing", async () => {
    const id = env.githubProject.id;
    const saved = await service.set(id, { tracker: { kind: "github" }, confirmReset: false });
    expect(saved.tracker).toEqual({ kind: "github" });
    expect(saved.reset).toBe(false);
    expect(sent).toEqual([]);
  });
});
