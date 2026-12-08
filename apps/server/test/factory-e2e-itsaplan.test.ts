import {
  type BreakdownChild,
  type FactoryItem,
  type GithubPr,
  ReviewVerdict,
} from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { updateChecklistTool } from "../src/mcp/tools/github/update-checklist";
import { triageIssue } from "../src/mcp/tools/pm/github";
import { planEpic } from "../src/mcp/tools/pm/plan-epic";
import type { AppServices } from "../src/services/container";
import { decomposeNoticeId } from "../src/services/factory/decompose";
import { FACTORY_LABEL } from "../src/services/factory/intake";
import { TrackerFactoryIssues } from "../src/services/factory/issues-port";
import { PrFollowUp } from "../src/services/github/follow-up";
import type { GithubService } from "../src/services/github/github-service";
import { GithubStore } from "../src/services/github/store";
import { TrackerIssuesPort } from "../src/services/orchestration/issues-port";
import type { RunnerPort } from "../src/services/runner-port";
import { MemorySecretStore } from "../src/services/secrets";
import { breakdownInboxId, decideBreakdown } from "../src/services/trackers/breakdown-approval";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { LifecycleScheduler } from "../src/services/trackers/lifecycle-scheduler";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { TrackerStatusMoves } from "../src/services/trackers/status-moves";
import { TrackerSync } from "../src/services/trackers/sync";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanTracker } from "./fakes/itsaplan";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { APPROVE, factorySteps } from "./support/factory-steps";

/**
 * CDEN-56: PR E end to end on the fake itsaplan. An epic with a PRD is handed to the PM
 * (Decompose), the PM reads it and proposes three children over two cycles, a person approves the
 * breakdown, the PM triages the children ready, the factory builds the leaves in dependency order
 * (each builder ticks its criteria), merges them, the merged-PR follow-up completes them, the epic
 * rolls up and each cycle closes, the next one taken on at once. Issues live in the fake itsaplan
 * and reach the factory only through the tracker sync and the issue projection; every write goes
 * through the itsaplan tracker, the PM and agent tools and the services the container wires.
 * Agent sessions and the code host are the scripted factory env (`createFactoryEnv`). */

let env: FactoryEnv;
let plan: FakeItsaplan;
let sync: TrackerSync;
let moves: TrackerStatusMoves;
let scheduler: LifecycleScheduler;
let services: AppServices;
let followUp: PrFollowUp;
const { item, tick } = factorySteps(() => env);

afterEach(() => {
  moves?.stop();
  env?.close();
});

const DAY = 86_400_000;
const date = (ms: number) => new Date(ms).toISOString().slice(0, 10);

function setup() {
  env = createFactoryEnv({ limits: { maxConcurrentSessions: 4 } });
  plan = new FakeItsaplan();
  const tracker = itsaplanTracker(plan);
  const limits = {
    ...env.project.factoryLimits,
    trustedAuthors: ["itsaplan:ann"],
    autoMerge: true,
  };
  env.updateProject({
    tracker:
      tracker.kind === "itsaplan" ? { ...tracker, advancePhasesAutomatically: true } : tracker,
    factoryLimits: limits,
  });
  env.model = async () => null;
  const secrets = new MemorySecretStore();
  void secrets.set("itsaplan.token", plan.key);
  const trackers = new TrackerRegistry([
    new ItsaplanTracker({ secrets, savedBaseUrl: () => FAKE_ITSAPLAN_URL, fetch: plan.fetch }),
  ]);
  const ctx = env.factory.ctx;
  const projects = { get: (id: string) => ctx.projects.get(id) };
  const issues = new GithubStore(env.db.db);
  const github = { data: issues, trackerSync: { soon: () => {} } } as unknown as GithubService;
  sync = new TrackerSync({
    trackers,
    store: issues,
    events: env.store,
    projects: () => [ctx.projects.get(env.project.id)],
  });
  // As the container wires it: issues from the tracker's projection, PRs on the scripted host.
  ctx.issues = new TrackerFactoryIssues({ trackers, projects, github });
  moves = new TrackerStatusMoves({
    events: env.store,
    trackers,
    projects,
    store: issues,
    rollups: issues,
    inbox: env.inbox,
  });
  moves.start();
  scheduler = new LifecycleScheduler({
    events: env.store,
    trackers,
    projects,
    store: issues,
    inbox: env.inbox,
    notify: (draft) => void env.notices.push(draft),
    now: () => env.now(),
  });
  ctx.eligibility = (project) => scheduler.eligibility(project);
  ctx.closePhases = (project) => scheduler.checkPhases(project.id);
  // The code host's merged-PR follow-up (FR-W1), as the GitHub service wires it; the scripted
  // runner has no process to stop.
  followUp = new PrFollowUp({
    repo: env.repo,
    runner: { request: async () => ({}) } as unknown as RunnerPort,
    inbox: env.inbox,
    issuesOf: (projectId) => {
      const project = ctx.projects.get(projectId);
      const tracker = trackers.forProject(project);
      return tracker ? { project, tracker } : null;
    },
    store: issues,
  });
  // What the PM's tool and the breakdown approval use of the application.
  services = {
    db: env.db.db,
    store: env.store,
    inbox: env.inbox,
    sessionRepo: env.repo,
    trackers,
    projects,
    github,
    factory: env.factory,
    orchestration: {
      messagePm: async () => undefined,
      issues: new TrackerIssuesPort(trackers, issues, moves),
    },
  } as unknown as AppServices;
  return env.factory.setMode(env.project.id, {
    mode: "software_factory",
    limits,
    tuning: { minBacklog: 0 },
  } as Parameters<FactoryEnv["factory"]["setMode"]>[1]);
}

/** Lets queued moves (`setImmediate`, then the fake's async fetch) run to the end. */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
}

/** Sync the tracker and let the moves it caused land, `rounds` times (one tree level each). */
async function syncNow(rounds = 1): Promise<void> {
  for (let i = 0; i < rounds; i++) {
    await sync.syncProject(env.project.id);
    await settle();
  }
}

async function factoryTick(): Promise<void> {
  await tick();
  await settle();
}

const stateOf = (id: number) =>
  plan.project.columns.find((c) => c.id === plan.issues.get(id)?.columnId)?.stateType;
const keyOf = (id: number) => `${plan.projectKey}-${plan.issues.get(id)?.sequenceNumber}`;
const commentsOn = (id: number) =>
  plan.entries
    .filter((e) => e.issueId === id && e.kind === "comment")
    .map((e) => (e.body ?? "").replace(/\s*<!-- codeden -->\s*$/, ""));
const byIssue = (number: number) =>
  env.factory.data.items(env.project.id).find((i) => i.issue?.number === number) as
    | FactoryItem
    | undefined;

/** A tool call, as a session makes it over MCP (the PM's by default). */
function toolContext(role: "pm" | "agent" = "pm", sessionId = "pm") {
  return {
    services,
    role,
    sessionId,
    projectId: env.project.id,
    caller: "mcp",
    signal: new AbortController().signal,
  } as Parameters<typeof planEpic.handler>[1];
}

async function pmTool(args: { number: number; children?: Partial<BreakdownChild>[] }) {
  return (await planEpic.handler(planEpic.input.parse(args), toolContext())) as Record<
    string,
    unknown
  >;
}

/** The PM triages a created child as ready, which moves it out of the backlog (FR-W1). */
async function triageReady(number: number) {
  await triageIssue.handler(triageIssue.input.parse({ number, decision: "ready" }), toolContext());
  await settle();
}

/**
 * The leaf's builder opens a PR that closes the issue, the reviewer approves, CodeDen merges it
 * and main stays green. The code host's `pr.merged` then reaches the merged-PR follow-up, which
 * completes the issue in itsaplan with a "Resolved by" comment (FR-W1).
 */
async function buildAndMerge(issueId: number) {
  const number = plan.issues.get(issueId)?.sequenceNumber as number;
  const it = byIssue(number) as FactoryItem;
  expect(it.stage).toBe("building");
  const builder = it.builderSessionId as string;
  const pr = env.gh.openPr({
    sessionId: builder,
    title: it.title,
    body: `Fixes ${keyOf(issueId)}\n\n## Test results\n- \`pnpm test\`: passed`,
    files: ["src/export.ts", "test/export.test.ts"],
    checks: "success",
  });
  // Before it ends its turn it ticks the acceptance criteria it met (FR-L9), on its own issue.
  const listed = (await updateChecklistTool.handler(
    updateChecklistTool.input.parse({}),
    toolContext("agent", builder),
  )) as string;
  const criteria = plan.checklists.filter((c) => c.issueId === issueId).flatMap((c) => c.items);
  expect(criteria).toHaveLength(1);
  expect(listed).toContain(criteria[0]?.content);
  await updateChecklistTool.handler(
    updateChecklistTool.input.parse({ items: criteria.map((c) => ({ id: String(c.id) })) }),
    toolContext("agent", builder),
  );
  expect(criteria.every((c) => c.done)).toBe(true);
  await env.setStatus(builder, "idle");
  await factoryTick();
  expect(item(it.id).stage).toBe("verifying");
  const reviewer = env.repo.get(item(it.id).reviewerSessionId as string);
  await env.factory.submitReview(reviewer, ReviewVerdict.parse(APPROVE));
  await env.setStatus(reviewer.id, "idle");
  await factoryTick();
  expect(env.gh.merges.map((m) => m.number)).toContain(pr.ref.number);
  expect(item(it.id).stage).toBe("watching");
  expect(
    commentsOn(issueId).some((c) =>
      c.startsWith(
        `Merged automatically by the CodeDen factory in [PR #${pr.ref.number}](${pr.ref.url})`,
      ),
    ),
  ).toBe(true);
  // Main's checks pass on the merge commit: the item is merged.
  env.gh.commitState.set(`merge${pr.ref.number}`, "success");
  for (let i = 0; i < 4 && item(it.id).stage !== "merged"; i++) await factoryTick();
  expect(item(it.id).stage).toBe("merged");
  const at = env.now().toISOString();
  const merged: GithubPr = {
    id: `${env.project.id}:${pr.ref.number}`,
    projectId: env.project.id,
    number: pr.ref.number,
    title: pr.ref.title ?? it.title,
    state: "merged",
    url: pr.ref.url,
    author: "codeden",
    headBranch: `codeden/${pr.ref.number}`,
    baseBranch: "main",
    headSha: pr.headSha,
    checks: { state: "success", total: 0, passed: 0, failed: 0, pending: 0, checks: [] },
    reviewDecision: "none",
    reviews: [],
    mergeable: "unknown",
    linkedIssues: [],
    requestedReviewers: [],
    commits: [],
    closingLines: [`Fixes ${keyOf(issueId)}`],
    sessionId: builder,
    createdAt: at,
    updatedAt: at,
    mergedAt: at,
    closedAt: at,
  };
  // The code host's poller records the merge in the PR projection, where the epic rollup reads it.
  env.store.append([{ type: "pr.merged", sessionId: null, payload: { pr: merged } }]);
  await followUp.handle("pr.merged", merged);
  expect(stateOf(issueId)).toBe("completed");
  // One comment links the PR: the factory's merge comment names it by its URL (CDEN-295), so the
  // follow-up's "Resolved by" doesn't say it again.
  expect(commentsOn(issueId).filter((c) => c.includes(pr.ref.url))).toHaveLength(1);
  await syncNow(2);
  return { item: it, pr };
}

const PRD = "# PRD: CSV export\n\nUsers export their data as CSV: a table, an API, a button.";

describe("the software factory end to end on itsaplan (CDEN-56)", () => {
  it("decomposes an epic with a PRD, builds its leaves in order over two cycles, rolls up and closes the cycle", async () => {
    await setup();
    const now = env.now().getTime();
    const c1 = plan.addCycle("Cycle 1", date(now - 7 * DAY), date(now + 7 * DAY));
    const c2 = plan.addCycle("Cycle 2", date(now + 8 * DAY), date(now + 21 * DAY));

    // The epic, by a trusted author, with its PRD and one subtask already done.
    const epic = plan.addIssue({ title: "CSV export", author: "ann", labels: [FACTORY_LABEL] });
    const spec = plan.addIssue({
      title: "Spec CSV export",
      author: "ann",
      columnId: plan.column("completed"),
    });
    plan.touch(spec.id, (i) => {
      i.parentId = epic.id;
    });
    plan.addDocument("PRD: CSV export", PRD, [epic.id]);
    await syncNow();

    // 1. Decompose: the epic goes to the PM, once, and is never built itself.
    await factoryTick();
    await factoryTick();
    const notices = env.notices.filter((n) => n.id.startsWith("factory.decompose:"));
    // The notice store keeps the first by id: one notice, however often it is raised.
    expect([...new Set(notices.map((n) => n.id))]).toEqual([
      decomposeNoticeId(env.project.id, { number: epic.sequenceNumber }),
    ]);
    expect(byIssue(epic.sequenceNumber)).toBeUndefined();

    // 2. The PM reads the epic with its PRD and the cycles, then proposes three children.
    const read = await pmTool({ number: epic.sequenceNumber });
    expect(read.documents).toEqual([
      expect.objectContaining({ title: "PRD: CSV export", content: PRD }),
    ]);
    expect((read.cycles as Array<{ name: string }>).map((c) => c.name)).toEqual([
      "Cycle 1",
      "Cycle 2",
    ]);
    const children: Partial<BreakdownChild>[] = [
      {
        title: "Export schema",
        body: "Add the table.",
        checklist: ["Table exists"],
        type: "bug",
        phase: String(c1),
      },
      {
        title: "Export API",
        body: "Serve it.",
        checklist: ["API serves CSV"],
        type: "bug",
        phase: String(c1),
        blockedBy: [0],
      },
      {
        title: "Export button",
        body: "Show it.",
        checklist: ["Button downloads"],
        type: "bug",
        phase: String(c2),
        blockedBy: [1],
      },
    ];
    const proposed = await pmTool({ number: epic.sequenceNumber, children });
    expect(proposed.created).toBeUndefined();
    const epicKey = keyOf(epic.id);
    expect(env.inbox.find(breakdownInboxId(env.project.id, epicKey))?.status).toBe("open");
    // Nothing is written to the tracker before the approval.
    expect([...plan.issues.values()].filter((i) => i.parentId === epic.id)).toHaveLength(1);

    // 3. A person approves: the children are created under the epic, in their cycles, linked.
    const decided = await decideBreakdown(services, env.project.id, epicKey, {
      decision: "approve",
      revision: proposed.revision as number,
    });
    expect(decided).toBeTruthy();
    const created = (title: string) => {
      const child = [...plan.issues.values()].find(
        (i) => i.parentId === epic.id && i.title === title,
      );
      if (!child) throw new Error(`${title} was not created under the epic`);
      return child;
    };
    const schema = created("Export schema");
    const api = created("Export API");
    const button = created("Export button");
    expect([schema.cycleId, api.cycleId, button.cycleId]).toEqual([c1, c1, c2]);
    expect(plan.links).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ from: schema.id, to: api.id, kind: "blocks" }),
        expect.objectContaining({ from: api.id, to: button.id, kind: "blocks" }),
      ]),
    );
    expect(env.inbox.find(breakdownInboxId(env.project.id, epicKey))?.status).not.toBe("open");
    await syncNow();
    // New issues land in the backlog (FR-I4), which is never built: the PM triages them ready.
    expect([schema, api, button].map((c) => stateOf(c.id))).toEqual([
      "backlog",
      "backlog",
      "backlog",
    ]);
    for (const c of [schema, api, button]) await triageReady(c.sequenceNumber);
    expect([schema, api, button].map((c) => stateOf(c.id))).toEqual([
      "unstarted",
      "unstarted",
      "unstarted",
    ]);
    await syncNow();

    // 4. Cycle 1: only the unblocked leaf starts; it moves to started and starts its epic.
    await factoryTick();
    await syncNow(2);
    expect(byIssue(schema.sequenceNumber)?.stage).toBe("building");
    expect(byIssue(api.sequenceNumber)?.stage ?? "backlog").toBe("backlog");
    expect(byIssue(button.sequenceNumber)?.stage ?? "backlog").toBe("backlog");
    expect(stateOf(schema.id)).toBe("started");
    expect(stateOf(api.id)).not.toBe("started");
    expect(stateOf(epic.id)).toBe("started");

    const schemaPr = (await buildAndMerge(schema.id)).pr;
    // The merged leaf unblocks the next one in the same cycle; the next cycle still waits.
    await factoryTick();
    await syncNow();
    expect(byIssue(api.sequenceNumber)?.stage).toBe("building");
    expect(stateOf(api.id)).toBe("started");
    expect(byIssue(button.sequenceNumber)?.stage ?? "backlog").toBe("backlog");
    expect(env.notices.filter((n) => n.type === "phase.closed")).toHaveLength(0);

    // 5. Cycle 1's last leaf merges: the cycle closes once, and cycle 2's leaf starts at once.
    const apiPr = (await buildAndMerge(api.id)).pr;
    await factoryTick();
    await syncNow();
    const closed = env.notices.filter((n) => n.type === "phase.closed");
    expect(closed).toHaveLength(1);
    expect(closed[0]?.data).toMatchObject({
      phase: { id: String(c1), name: "Cycle 1" },
      closedLeaves: 2,
      nextPhase: { id: String(c2), name: "Cycle 2" },
    });
    expect(env.inbox.find(`inbox:phase-closed:${env.project.id}:${c1}`)?.body).toContain(
      "Cycle 1 is complete: 2 leaves closed.",
    );
    expect(byIssue(button.sequenceNumber)?.stage).toBe("building");
    expect(stateOf(epic.id)).toBe("started");

    // 6. The last leaf merges: the epic rolls up to completed with a summary comment.
    const buttonPr = (await buildAndMerge(button.id)).pr;
    await factoryTick();
    await syncNow(2);
    expect(stateOf(epic.id)).toBe("completed");
    // Each built leaf lists the PR that closed it; the spec, done by hand, has none.
    const summary = commentsOn(epic.id).at(-1) ?? "";
    const line = (id: number) => `- ${keyOf(id)} ${plan.issues.get(id)?.title}:`;
    const prLine = (id: number, pr: { ref: { number: number; url: string } }) =>
      `${line(id)} [#${pr.ref.number}](${pr.ref.url})`;
    expect(summary.split("\n")).toEqual(
      expect.arrayContaining([
        `${line(spec.id)} no merged PR`,
        prLine(schema.id, schemaPr),
        prLine(api.id, apiPr),
        prLine(button.id, buttonPr),
      ]),
    );

    // The board and scorecard roll the work up by epic and by cycle.
    const byEpic = await env.factory.scorecard(env.project.id, 30, "epic");
    expect(byEpic.groups).toEqual([
      expect.objectContaining({ done: 3, total: 3, prsMerged: 3, blocked: 0 }),
    ]);
    const byCycle = await env.factory.scorecard(env.project.id, 30, "cycle");
    expect(byCycle.groups).toEqual([
      expect.objectContaining({
        group: expect.objectContaining({ name: "Cycle 1" }),
        done: 2,
        total: 2,
      }),
      expect.objectContaining({
        group: expect.objectContaining({ name: "Cycle 2" }),
        done: 1,
        total: 1,
      }),
    ]);
    // No cycle closed twice, and cycle 2 closes now that its leaf is done.
    expect(env.notices.filter((n) => n.type === "phase.closed")).toHaveLength(2);
  });
});
