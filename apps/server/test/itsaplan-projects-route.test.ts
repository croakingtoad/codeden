import { defaultSettings, ItsaplanProjectsResponse, type Settings } from "@codeden/contracts";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { integrationRoutes } from "../src/routes/integrations";
import type { AppServices } from "../src/services/container";
import { ItsaplanConnection } from "../src/services/trackers/itsaplan/connection";
import { FAKE_ITSAPLAN_URL, FakeItsaplan } from "./fakes/itsaplan";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * CDEN-118 (from CDEN-31 QC): `GET /api/integrations/itsaplan/projects`, the project key picker
 * (FR-U1). It asks itsaplan with the saved key at the saved URL, leaves archived projects out, and
 * never returns the key (NFR-4).
 */

const OTHER_URL = "https://other.test";

let env: GithubEnv;
let fake: FakeItsaplan;
let app: Hono;
/** Every itsaplan request, as sent: its URL and the key it carried. */
let sent: Array<{ url: string; key: string | null }>;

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
  sent.push({ url: url.toString(), key: new Headers(init?.headers).get("x-api-key") });
  const response = await fake.fetch(url.toString(), init);
  if (url.pathname !== "/projects" || !response.ok) return response;
  // Besides the fake's own project: one in another team, and an archived one.
  const listed = (await response.json()) as Array<Record<string, unknown>>;
  return Response.json([
    ...listed,
    { ...listed[0], key: "OPS", ref: "ops.OPS", name: "Ops", teamName: "Ops team" },
    { ...listed[0], key: "OLD", ref: "team.OLD", name: "Old", archivedAt: "2026-11-01T00:00:00Z" },
  ]);
};

beforeEach(async () => {
  env = createGithubEnv();
  fake = new FakeItsaplan();
  sent = [];
  await env.secrets.set("itsaplan.token", fake.key);
  const connection = new ItsaplanConnection({
    secrets: env.secrets,
    settings: { get: settings, update: () => settings() },
    store: env.store,
    projects: () => [],
    fetch: fakeFetch,
  });
  app = new Hono().route(
    "/api/integrations",
    integrationRoutes({ itsaplan: connection } as unknown as AppServices),
  );
});

afterEach(async () => {
  await env.close();
});

describe("GET /api/integrations/itsaplan/projects (CDEN-118)", () => {
  it("lists the projects the saved key sees at the saved URL, without archived ones", async () => {
    env.itsaplanBaseUrl = OTHER_URL;

    const res = await app.request("/api/integrations/itsaplan/projects");

    expect(res.status).toBe(200);
    const body = ItsaplanProjectsResponse.parse(await res.json());
    expect(body.projects.map((p) => p.ref)).toEqual([`team.${fake.projectKey}`, "ops.OPS"]);
    expect(body.projects[1]).toEqual({
      key: "OPS",
      ref: "ops.OPS",
      name: "Ops",
      teamName: "Ops team",
    });
    // The saved URL and the saved key, nothing else.
    expect(sent).toEqual([{ url: `${OTHER_URL}/projects`, key: fake.key }]);
  });

  it("returns no key in the response", async () => {
    const res = await app.request("/api/integrations/itsaplan/projects");

    expect(res.status).toBe(200);
    const text = await res.text();
    expect(text).not.toContain(fake.key);
    // The raw body, not a parsed one (parsing would drop extra fields): only the summary fields.
    const raw = JSON.parse(text) as { projects: Array<Record<string, unknown>> };
    expect(Object.keys(raw)).toEqual(["projects"]);
    expect(raw.projects.length).toBeGreaterThan(0);
    for (const project of raw.projects) {
      expect(Object.keys(project).sort()).toEqual(["key", "name", "ref", "teamName"]);
    }
  });
});
