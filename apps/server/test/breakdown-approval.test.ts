import { join } from "node:path";
import { BreakdownProposal, EventEnvelope, type Project } from "@codeden/contracts";
import { ImageEngineRegistry } from "@codeden/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openDatabase } from "../src/db/client";
import { applyProjection } from "../src/events/projector";
import { ensureHome } from "../src/paths";
import { projectBreakdownRoutes } from "../src/routes/breakdowns";
import { errorResponse } from "../src/routes/validate";
import { type AppServices, createServices } from "../src/services/container";
import type { RunnerPort } from "../src/services/runner-port";
import { MemorySecretStore } from "../src/services/secrets";
import {
  breakdownInboxId,
  decideBreakdown,
  routeProposal,
} from "../src/services/trackers/breakdown-approval";
import { breakdownRevisions } from "../src/services/trackers/breakdowns";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { SettingsStore } from "../src/settings-store";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanTracker } from "./fakes/itsaplan";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * CDEN-66 (FR-L8): a proposed breakdown waits in the inbox in Manual, Assisted and software
 * factory projects; from there a person approves it (its children are created in the tracker),
 * asks for changes (the PM revises it) or edits in the tracker first (the PM re-proposes). A
 * dark factory approves by itself and records a factory decision.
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
  { title: "Schema", body: "Add the table.", checklist: ["migration is additive"], type: "task" },
  { title: "API", body: "Serve it.", checklist: [], type: "feature", blockedBy: [0] },
];

describe("breakdown approval (FR-L8)", () => {
  let env: GithubEnv;
  let services: AppServices;
  let project: Project;
  let fake: FakeItsaplan;
  let toPm: ReturnType<typeof vi.fn>;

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
    toPm = vi.fn(async () => ({ status: "queued" }));
    services.orchestration.messagePm = toPm as unknown as AppServices["orchestration"]["messagePm"];
  }

  function setMode(mode: Project["autonomyMode"]): void {
    project = { ...project, autonomyMode: mode };
    env.store.append([{ type: "project.updated", sessionId: null, payload: { project } }]);
  }

  const propose = async (number: number, children: unknown[] = CHILDREN) => {
    const out = (await services.tools.call(
      "plan_epic",
      { number, children },
      {
        role: "pm",
        sessionId: "pm",
        projectId: project.id,
        caller: "mcp",
        signal: new AbortController().signal,
      },
    )) as { isError?: boolean; text: string };
    expect(out.isError ?? false, out.text).toBe(false);
    return JSON.parse(out.text) as { revision: number; created?: string[] };
  };

  /** An epic in the fake, and its key. */
  const epic = () => {
    const issue = fake.addIssue({ title: "Export" });
    return { issue, key: `${fake.projectKey}-${issue.sequenceNumber}` };
  };
  const children = (parentId: number) =>
    [...fake.issues.values()].filter((i) => i.parentId === parentId);
  const card = (key: string) => services.inbox.find(breakdownInboxId(project.id, key));

  afterEach(async () => {
    services.automations.stop();
    services.github.stop();
    await env.close();
  });

  for (const mode of ["manual", "assisted", "software_factory"] as const) {
    it(`puts the proposal in the inbox in ${mode} mode and creates nothing`, async () => {
      setup();
      setMode(mode);
      const { issue, key } = epic();
      await propose(issue.sequenceNumber);
      const item = card(key);
      expect(item).toMatchObject({
        kind: "breakdown_approval",
        status: "open",
        notify: "needs_you",
        title: `Approve the breakdown of ${key} Export`,
        issue: { number: issue.sequenceNumber, key },
      });
      expect(item?.body).toContain("1. Schema (task)");
      expect(item?.body).toContain("2. API (feature; waits for 1)");
      expect(children(issue.id)).toEqual([]);
    });
  }

  it("approve creates the children under the epic, in order, with their waits and checklists", async () => {
    setup();
    const { issue, key } = epic();
    await propose(issue.sequenceNumber);
    const res = await decideBreakdown(services, project.id, key, {
      decision: "approve",
      revision: 1,
    });
    const created = children(issue.id);
    expect(created.map((c) => c.title)).toEqual(["Schema", "API"]);
    const [schema, api] = created;
    expect(res.revisions[0]?.decision).toMatchObject({
      state: "approved",
      by: "user",
      createdKeys: [
        `${fake.projectKey}-${schema?.sequenceNumber}`,
        `${fake.projectKey}-${api?.sequenceNumber}`,
      ],
    });
    expect(fake.links).toContainEqual(
      expect.objectContaining({ from: api?.id, to: schema?.id, kind: "blocked_by" }),
    );
    expect(fake.checklists.filter((c) => c.issueId === schema?.id)).toHaveLength(1);
    expect(card(key)?.status).toBe("resolved");
    // Approving it again creates nothing twice.
    await expect(
      decideBreakdown(services, project.id, key, { decision: "approve", revision: 1 }),
    ).rejects.toMatchObject({ code: "breakdown_not_pending" });
    expect(children(issue.id)).toHaveLength(2);
  });

  it("ask for changes prompts the PM, and its next revision supersedes the old one in the inbox", async () => {
    setup();
    const { issue, key } = epic();
    await propose(issue.sequenceNumber);
    await decideBreakdown(services, project.id, key, {
      decision: "request_changes",
      revision: 1,
      feedback: "Split the API child in two.",
    });
    expect(card(key)?.status).toBe("resolved");
    expect(toPm).toHaveBeenCalledTimes(1);
    const [pid, text, origin] = toPm.mock.calls[0] ?? [];
    expect(pid).toBe(project.id);
    expect(text).toContain("> Split the API child in two.");
    expect(text).toContain(`plan_epic with number ${issue.sequenceNumber}`);
    expect(origin).toEqual({ caller: "ui", sessionId: null });

    const next = await propose(issue.sequenceNumber, [CHILDREN[0]]);
    expect(next.revision).toBe(2);
    const item = card(key);
    expect(item?.status).toBe("open");
    expect(item?.body).toContain("Revision 2: 1 children.");
    const revisions = breakdownRevisions(services.db, project.id, key);
    expect(revisions.map((r) => [r.revision, r.superseded, r.decision?.state ?? null])).toEqual([
      [1, true, "changes_requested"],
      [2, false, null],
    ]);
    expect(revisions[0]?.decision?.feedback).toBe("Split the API child in two.");
    // A decision on the superseded revision is refused.
    await expect(
      decideBreakdown(services, project.id, key, { decision: "approve", revision: 1 }),
    ).rejects.toMatchObject({ code: "breakdown_changed" });
    expect(children(issue.id)).toEqual([]);
  });

  it("edit in tracker first keeps the card open until they are done, then the PM re-proposes", async () => {
    setup();
    const { issue, key } = epic();
    await propose(issue.sequenceNumber);
    await decideBreakdown(services, project.id, key, { decision: "edit_in_tracker", revision: 1 });
    expect(card(key)).toMatchObject({
      status: "open",
      title: `Editing in the tracker first: ${key}`,
    });
    expect(toPm).not.toHaveBeenCalled();

    await decideBreakdown(services, project.id, key, { decision: "edited", revision: 1 });
    expect(card(key)?.status).toBe("resolved");
    expect(toPm).toHaveBeenCalledTimes(1);
    expect(toPm.mock.calls[0]?.[1]).toContain("Propose it again from the edited source");
    expect(breakdownRevisions(services.db, project.id, key)[0]?.decision?.state).toBe("edited");
    expect(children(issue.id)).toEqual([]);
  });

  it("refuses 'done editing' before editing started", async () => {
    setup();
    const { issue, key } = epic();
    await propose(issue.sequenceNumber);
    await expect(
      decideBreakdown(services, project.id, key, { decision: "edited", revision: 1 }),
    ).rejects.toMatchObject({ code: "breakdown_not_pending" });
  });

  it("a dark factory approves by itself and records a factory decision", async () => {
    setup();
    setMode("dark_factory");
    const { issue, key } = epic();
    const out = await propose(issue.sequenceNumber);
    const created = children(issue.id);
    expect(created.map((c) => c.title)).toEqual(["Schema", "API"]);
    expect(out.created).toEqual(created.map((c) => `${fake.projectKey}-${c.sequenceNumber}`));
    expect(card(key)).toBeUndefined();
    expect(breakdownRevisions(services.db, project.id, key)[0]?.decision).toMatchObject({
      state: "approved",
      by: "factory",
    });
    const decision = services.inbox
      .list({ projectId: project.id })
      .find((i) => i.title.startsWith("Factory decided: Approve the breakdown of"));
    expect(decision?.body).toContain(`under ${key}`);
  });

  it("serves the revisions and takes a decision over HTTP", async () => {
    setup();
    const { issue, key } = epic();
    await propose(issue.sequenceNumber);
    const app = projectBreakdownRoutes(services);
    const read = await app.request(`/${project.id}/breakdowns/${key}`);
    expect(await read.json()).toMatchObject({ issueKey: key, revisions: [{ revision: 1 }] });
    const decided = await app.request(`/${project.id}/breakdowns/${key}/decision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "approve", revision: 1 }),
    });
    expect(decided.status).toBe(200);
    expect(children(issue.id)).toHaveLength(2);
  });

  it("a GitHub Issues project takes no decision and gets no approval card (NFR-3)", async () => {
    setup(false);
    const key = "GH-7";
    const app = projectBreakdownRoutes(services).onError((e, c) => errorResponse(e, c));
    const decided = await app.request(`/${project.id}/breakdowns/${key}/decision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "approve", revision: 1 }),
    });
    expect(decided.status).toBe(400);
    const proposal = BreakdownProposal.parse({
      projectId: project.id,
      issueKey: key,
      issueNumber: 7,
      revision: 1,
      children: CHILDREN,
      proposedAt: new Date().toISOString(),
    });
    await expect(routeProposal(services, project, proposal, "Export")).rejects.toMatchObject({
      status: 400,
    });
    expect(card(key)).toBeUndefined();
    expect(
      services.inbox.list({ projectId: project.id }).filter((i) => i.kind === "breakdown_approval"),
    ).toEqual([]);
  });

  it("rebuilds the decisions from the event log", async () => {
    setup();
    const { issue, key } = epic();
    await propose(issue.sequenceNumber);
    await decideBreakdown(services, project.id, key, { decision: "approve", revision: 1 });
    const rebuilt = openDatabase(join(env.dir, "rebuilt.db"));
    try {
      rebuilt.db.transaction((tx) => {
        for (const raw of env.store.listAfter(0, 100_000)) {
          applyProjection(tx, EventEnvelope.parse(raw));
        }
      });
      expect(breakdownRevisions(rebuilt.db, project.id, key)).toEqual(
        breakdownRevisions(services.db, project.id, key),
      );
    } finally {
      rebuilt.close();
    }
  });
});
