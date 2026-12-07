import { join } from "node:path";
import { EventEnvelope, type Project } from "@codeden/contracts";
import { ImageEngineRegistry } from "@codeden/providers";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/db/client";
import { applyProjection } from "../src/events/projector";
import { ensureHome } from "../src/paths";
import { type AppServices, createServices } from "../src/services/container";
import type { RunnerPort } from "../src/services/runner-port";
import { MemorySecretStore } from "../src/services/secrets";
import { breakdownRevisions } from "../src/services/trackers/breakdowns";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { SettingsStore } from "../src/settings-store";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanTracker } from "./fakes/itsaplan";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * CDEN-43 (FR-L7, A2): `plan_epic` reads an epic (or an oversized leaf) with its linked documents
 * and stores the PM's proposed children as versioned revisions, event-sourced in CodeDen. It
 * writes nothing to the tracker, and is offered only where the tracker nests issues (NFR-3).
 */

const runner: RunnerPort = {
  isConnected: () => true,
  runnerId: () => "r1",
  providers: () => [],
  mcpProxyUrl: () => null,
  waitForConnection: async () => true,
  request: (async () => ({})) as RunnerPort["request"],
};

const CHILDREN = [
  {
    title: "Schema",
    body: "Add the table.",
    checklist: ["migration is additive"],
    type: "task",
    phase: null,
    blockedBy: [],
  },
  { title: "API", body: "Serve it.", checklist: [], type: "feature", blockedBy: [0] },
];

describe("plan_epic (FR-L7)", () => {
  let env: GithubEnv;
  let services: AppServices;
  let project: Project;
  let fake: FakeItsaplan;

  function setup(onItsaplan = true): void {
    fake = new FakeItsaplan();
    env = createGithubEnv(onItsaplan ? { tracker: itsaplanTracker(fake) } : {});
    project = env.githubProject;
    const paths = ensureHome(join(env.dir, "home"));
    const secrets = new MemorySecretStore();
    void secrets.set("itsaplan.token", fake.key);
    const adapter = new ItsaplanTracker({
      secrets,
      savedBaseUrl: () => FAKE_ITSAPLAN_URL,
      fetch: fake.fetch,
    });
    services = createServices({
      db: env.db.db,
      store: env.store,
      settings: new SettingsStore(paths.settings),
      paths,
      runner,
      secrets: new MemorySecretStore(),
      imageEngines: new ImageEngineRegistry([]),
      userHome: env.dir,
      github: { fetch: env.gh.fetch, baseUrl: "https://api.github.test" },
      automations: { rescanMs: 0 },
      ...(onItsaplan ? { trackers: new TrackerRegistry([adapter]) } : {}),
    });
  }

  const call = async (args: Record<string, unknown>) => {
    const out = (await services.tools.call("plan_epic", args, {
      role: "pm",
      sessionId: "pm",
      projectId: project.id,
      caller: "mcp",
      signal: new AbortController().signal,
    })) as { isError?: boolean; text: string };
    return { error: out.isError === true, text: out.text };
  };

  const listed = () =>
    services.tools
      .forRole("pm", { projectId: project.id, sessionId: "pm" })
      .map((t) => t.name)
      .includes("plan_epic");

  /** Requests to the fake that change something (anything but a read). */
  const writes = () => fake.requests.filter((r) => !r.startsWith("GET "));

  afterEach(async () => {
    services.automations.stop();
    services.github.stop();
    await env.close();
  });

  it("reads the epic, its linked documents and cycles, without writing to the tracker", async () => {
    setup();
    const epic = fake.addIssue({ title: "Export", description: "Export everything." });
    const child = fake.addIssue({ title: "CSV" });
    fake.touch(child.id, (i) => (i.parentId = epic.id));
    fake.addDocument("PRD: Export", "Users export data as CSV and JSON.", [epic.id]);
    fake.addCycle("Cycle 1", "2026-12-01", "2026-12-14");
    const before = writes().length;

    const out = await call({ number: epic.sequenceNumber });
    expect(out.error).toBe(false);
    const read = JSON.parse(out.text);
    expect(read.issue).toMatchObject({
      key: `${fake.projectKey}-${epic.sequenceNumber}`,
      title: "Export",
      body: "Export everything.",
      epic: true,
    });
    expect(read.documents).toEqual([
      expect.objectContaining({
        title: "PRD: Export",
        content: "Users export data as CSV and JSON.",
      }),
    ]);
    expect(read.cycles.map((c: { name: string }) => c.name)).toEqual(["Cycle 1"]);
    expect(read.proposals).toEqual([]);
    expect(writes().slice(before)).toEqual([]);
  });

  it("stores each proposal as a new revision, keeps the first, and writes nothing to the tracker", async () => {
    setup();
    const leaf = fake.addIssue({ title: "Too big a leaf" });
    const key = `${fake.projectKey}-${leaf.sequenceNumber}`;
    const before = writes().length;

    const first = await call({ number: leaf.sequenceNumber, children: CHILDREN });
    expect(first.error).toBe(false);
    expect(JSON.parse(first.text)).toMatchObject({ issue: key, revision: 1, children: 2 });
    const second = await call({ number: leaf.sequenceNumber, children: [CHILDREN[0]] });
    expect(JSON.parse(second.text)).toMatchObject({ revision: 2, children: 1 });

    const revisions = breakdownRevisions(services.db, project.id, key);
    expect(revisions.map((r) => [r.revision, r.children.length])).toEqual([
      [1, 2],
      [2, 1],
    ]);
    expect(revisions[0]?.children[1]).toEqual({
      title: "API",
      body: "Serve it.",
      checklist: [],
      type: "feature",
      phase: null,
      blockedBy: [0],
    });
    // A read lists both revisions.
    const read = JSON.parse((await call({ number: leaf.sequenceNumber })).text);
    expect(read.proposals.map((p: { revision: number }) => p.revision)).toEqual([1, 2]);
    expect(writes().slice(before)).toEqual([]);
  });

  it("refuses a child that waits for itself or a later sibling", async () => {
    setup();
    const epic = fake.addIssue({ title: "Epic" });
    const out = await call({
      number: epic.sequenceNumber,
      children: [
        { title: "A", body: "", blockedBy: [1] },
        { title: "B", body: "" },
      ],
    });
    expect(out.error).toBe(true);
    expect(out.text).toContain("earlier sibling");
    expect(breakdownRevisions(services.db, project.id, `${fake.projectKey}-1`)).toEqual([]);
  });

  it("refuses a child whose cycle is not one of the project's, and keeps one that is (CDEN-189)", async () => {
    setup();
    const epic = fake.addIssue({ title: "Epic" });
    const key = `${fake.projectKey}-${epic.sequenceNumber}`;
    const cycle = String(fake.addCycle("Cycle 1", "2026-12-01", "2026-12-14"));
    const child = (phase: string) => ({ title: "A", body: "", phase });

    const out = await call({ number: epic.sequenceNumber, children: [child("999")] });
    expect(out.error).toBe(true);
    expect(out.text).toContain('child 0 ("A") names cycle 999');
    expect(out.text).toContain(`${cycle} (Cycle 1)`);
    expect(breakdownRevisions(services.db, project.id, key)).toEqual([]);

    const ok = await call({ number: epic.sequenceNumber, children: [child(cycle)] });
    expect(ok.error).toBe(false);
    expect(breakdownRevisions(services.db, project.id, key)[0]?.children[0]?.phase).toBe(cycle);
  });

  it("rebuilds the proposals from the event log (A2)", async () => {
    setup();
    const epic = fake.addIssue({ title: "Epic" });
    const key = `${fake.projectKey}-${epic.sequenceNumber}`;
    await call({ number: epic.sequenceNumber, children: CHILDREN });
    await call({ number: epic.sequenceNumber, children: [CHILDREN[0]] });

    const rebuilt = openDatabase(join(env.dir, "rebuilt.db"));
    try {
      rebuilt.db.transaction((tx) => {
        for (const raw of env.store.listAfter(0, 100_000)) {
          applyProjection(tx, EventEnvelope.parse(raw));
        }
      });
      // The two plan_epic calls above must survive the rebuild: an empty
      // rebuild would otherwise match an empty live list.
      expect(breakdownRevisions(rebuilt.db, project.id, key).map((r) => r.revision)).toEqual([
        1, 2,
      ]);
      expect(breakdownRevisions(rebuilt.db, project.id, key)).toEqual(
        breakdownRevisions(services.db, project.id, key),
      );
    } finally {
      rebuilt.close();
    }
  });

  it("is not offered in a GitHub Issues project (NFR-3)", async () => {
    setup(false);
    expect(listed()).toBe(false);
    const out = await call({ number: 1 });
    expect(out.error).toBe(true);
  });

  it("is offered in an itsaplan project", () => {
    setup();
    expect(listed()).toBe(true);
  });
});
