import { defaultSettings, type Project, type Settings } from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ProjectService } from "../src/services/projects/project-service";
import { ItsaplanConnection } from "../src/services/trackers/itsaplan/connection";
import { ProjectTrackerService } from "../src/services/trackers/project-tracker";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanTracker } from "./fakes/itsaplan";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * CDEN-125: the shared-key check of a bare-key itsaplan tracker. An outage proves nothing, so it
 * still reads as ready; a key itsaplan rejects or a project list CodeDen can't read is reported
 * as unavailable instead of ready. Every failure is logged.
 */

const ts = "2026-11-07T10:00:00.000Z";

let env: GithubEnv;
let fake: FakeItsaplan;
let service: ProjectTrackerService;
let logs: string[];
/** When set, `GET /projects` answers this instead of the fake's list. */
let projectsAnswer: (() => Response) | null;

const fakeFetch: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.origin !== FAKE_ITSAPLAN_URL) return new Response("{}", { status: 404 });
  if (url.pathname === "/projects" && projectsAnswer) return projectsAnswer();
  return fake.fetch(url.toString(), init);
};

function settings(): Settings {
  const defaults = defaultSettings();
  const itsaplan = { ...defaults.integrations.itsaplan, baseUrl: env.itsaplanBaseUrl };
  return { ...defaults, integrations: { ...defaults.integrations, itsaplan } };
}

beforeEach(async () => {
  env = createGithubEnv();
  fake = new FakeItsaplan();
  logs = [];
  projectsAnswer = null;
  await env.secrets.set("itsaplan.token", fake.key);
  const projects = new ProjectService({
    db: env.db.db,
    store: env.store,
    exec: async () => ({ code: 0, stdout: "", stderr: "" }) as never,
    projectsDir: env.dir,
  });
  service = new ProjectTrackerService({
    projects,
    store: env.store,
    trackers: env.service.trackers,
    itsaplan: new ItsaplanConnection({
      secrets: env.secrets,
      settings: { get: settings, update: () => settings() },
      store: env.store,
      projects: () => projects.list({ includeArchived: true }),
      fetch: fakeFetch,
    }),
    db: env.db.db,
    log: (message) => logs.push(message),
  });
});

afterEach(async () => {
  await env.close();
});

/** The local project on the fake's project, saved by its bare key. */
function onBareKey(): Project {
  const project = { ...env.localProject, tracker: itsaplanTracker(fake), updatedAt: ts };
  env.store.append([{ type: "project.updated", sessionId: null, payload: { project } }]);
  return project;
}

describe("the shared-key check when the project list fails (CDEN-125)", () => {
  it("is ready when the list answers and no other team uses the key", async () => {
    expect(await service.availability(onBareKey())).toEqual({ state: "ready" });
    expect(logs).toEqual([]);
  });

  it("stays ready on an outage (5xx, unreachable, rate limit), and logs it", async () => {
    const project = onBareKey();
    const outages: Array<() => Response> = [
      () => new Response("down", { status: 503 }),
      () => {
        throw new TypeError("fetch failed");
      },
      () => new Response("{}", { status: 429, headers: { "retry-after": "1" } }),
    ];
    for (const answer of outages) {
      projectsAnswer = answer;
      expect(await service.availability(project)).toEqual({ state: "ready" });
    }
    expect(logs).toHaveLength(3);
    expect(logs.every((l) => l.includes(fake.projectKey))).toBe(true);
  });

  it("reports a rejected key (401) as not connected, and logs it", async () => {
    projectsAnswer = () => Response.json({ error: "Invalid API key" }, { status: 401 });
    const availability = await service.availability(onBareKey());
    expect(availability).toMatchObject({ state: "unavailable", reason: "itsaplan_not_connected" });
    expect(availability.state === "unavailable" && availability.message).toContain("rejected");
    expect(logs).toHaveLength(1);
  });

  it("reports a key refused access (403) as not connected, and logs it", async () => {
    projectsAnswer = () => Response.json({ error: "Forbidden" }, { status: 403 });
    const availability = await service.availability(onBareKey());
    expect(availability).toMatchObject({ state: "unavailable", reason: "itsaplan_not_connected" });
    expect(availability.state === "unavailable" && availability.message).toContain("refused");
    expect(logs).toHaveLength(1);
  });

  it("reports a project list it can't read as unreadable, and logs it", async () => {
    projectsAnswer = () => Response.json({ unexpected: true });
    const availability = await service.availability(onBareKey());
    expect(availability).toMatchObject({ state: "unavailable", reason: "itsaplan_unreadable" });
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain("not understood");
  });

  it("a tracker saved by its ref sends no request, so a failing list can't affect it", async () => {
    projectsAnswer = () => Response.json({ error: "Invalid API key" }, { status: 401 });
    const byRef = {
      ...env.localProject,
      tracker: { ...itsaplanTracker(fake), projectRef: `team.${fake.projectKey}` },
      updatedAt: ts,
    };
    expect(await service.availability(byRef)).toEqual({ state: "ready" });
    expect(logs).toEqual([]);
  });
});
