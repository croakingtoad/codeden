import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type FactoryItem,
  FactoryLimits,
  type Project,
  type RunnerCommandName,
  type RunnerCommandOf,
} from "@codeden/contracts";
import { ImageEngineRegistry } from "@codeden/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureHome } from "../src/paths";
import { type AppServices, createServices } from "../src/services/container";
import { handleFailure } from "../src/services/factory/failures";
import { FACTORY_LABEL } from "../src/services/factory/intake";
import { closeAsSplit, closeSplitPrs, splitNoticeId } from "../src/services/factory/split";
import type { RunnerPort } from "../src/services/runner-port";
import { MemorySecretStore } from "../src/services/secrets";
import { breakdownInboxId, decideBreakdown } from "../src/services/trackers/breakdown-approval";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { SettingsStore } from "../src/settings-store";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanTracker } from "./fakes/itsaplan";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * CDEN-51 (FR-F5, FR-L8): a leaf whose change fails the size check is split instead of failing.
 * On itsaplan the PM proposes the split with `plan_epic`, approved by the same rule as the
 * Decompose step: a person outside a dark factory, the dark factory itself (a recorded factory
 * decision). Once applied, the children sit under the original with its links, the original is a
 * started epic, its session is stopped, its item is `split`, its pull request closed and its
 * branch kept. A GitHub Issues project keeps today's size failure (NFR-3).
 */

const CHILDREN = [
  { title: "Export schema", body: "Add the table.", checklist: [], type: "task" },
  { title: "Export API", body: "Serve it.", checklist: [], type: "feature", blockedBy: [0] },
];

let env: GithubEnv;
let services: AppServices;
let project: Project;
let fake: FakeItsaplan;
const runnerCalls: Array<RunnerCommandOf<RunnerCommandName>> = [];

afterEach(async () => {
  vi.useRealTimers();
  runnerCalls.length = 0;
  services?.statusMoves.stop();
  await env?.close();
});

async function setup(
  mode: "software_factory" | "dark_factory",
  tracker: "itsaplan" | "github" = "itsaplan",
): Promise<void> {
  // The fake tracker's clock starts 2026-12-01 09:00, after the factory is switched on.
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-01T08:00:00.000Z"));
  fake = new FakeItsaplan();
  env = createGithubEnv(tracker === "itsaplan" ? { tracker: itsaplanTracker(fake) } : {});
  const paths = ensureHome(join(env.dir, "home"));
  const secrets = new MemorySecretStore();
  void secrets.set("itsaplan.token", fake.key);
  // Records what the factory asks of the runner; a stop ends the session as the runner's would.
  const runner: RunnerPort = {
    isConnected: () => true,
    runnerId: () => "r1",
    providers: () => [],
    mcpProxyUrl: () => null,
    waitForConnection: async () => true,
    request: (async (command: RunnerCommandOf<RunnerCommandName>) => {
      runnerCalls.push(command);
      return {};
    }) as RunnerPort["request"],
  };
  services = createServices({
    db: env.db.db,
    store: env.store,
    settings: new SettingsStore(paths.settings),
    paths,
    runner,
    // `gh auth token` signs in to the fake GitHub, where the pull requests are.
    exec: async (command, args) =>
      command === "gh" && args[0] === "auth"
        ? { code: 0, stdout: "tok-1\n", stderr: "", notFound: false, timedOut: false, path: "gh" }
        : { code: null, stdout: "", stderr: "", notFound: true, timedOut: false, path: null },
    secrets: new MemorySecretStore(),
    imageEngines: new ImageEngineRegistry([]),
    userHome: env.dir,
    github: { fetch: env.gh.fetch, baseUrl: "https://api.github.test" },
    automations: { rescanMs: 0 },
    trackers: new TrackerRegistry([
      new ItsaplanTracker({ secrets, savedBaseUrl: () => FAKE_ITSAPLAN_URL, fetch: fake.fetch }),
    ]),
  });
  project = env.githubProject;
  mkdirSync(join(project.path, ".codeden"), { recursive: true });
  writeFileSync(join(project.path, ".codeden", "VISION.md"), "# Vision\n\nExport data.\n");
  await services.factory.setMode(project.id, {
    mode,
    limits: FactoryLimits.parse({
      trustedAuthors: ["itsaplan:ann", "ann"],
      dailyBudget: { usd: 10 },
    }),
  });
  project = services.projects.get(project.id);
}

const tick = () => services.factory.tick(project.id);
const sync = () => services.github.trackerSync.syncProject(project.id);
const itemFor = (number: number) =>
  services.factory.data.items(project.id).find((i) => i.issue?.number === number);
const pmNotices = () =>
  services.orchestration.notices.list({ projectId: project.id, target: "pm" });
const flush = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setImmediate(r));
};

/**
 * Put the issue's item where the size check failed: building finished, a running builder in its
 * worktree on its branch, an open pull request whose size check failed. Then the failure is
 * handled as the loop does.
 */
async function failOnSize(number: number): Promise<FactoryItem> {
  const item = itemFor(number);
  if (!item) throw new Error(`no item for #${number}`);
  const builder = env.addSession({ status: "running", branch: "codeden/export-data" });
  const pr = env.gh.addPr("codeden/export-data", { title: item.title });
  const at = new Date().toISOString();
  const failing = services.factory.data.updateItem(item.id, (i) => ({
    ...i,
    stage: "verifying",
    builderSessionId: builder.id,
    sessionIds: [builder.id],
    pr: { number: pr.number, url: `https://github.com/o/r/pull/${pr.number}`, state: "open" },
    checks: [
      { name: "ci", state: "pass", detail: null, escalate: false, at },
      { name: "size", state: "fail", detail: "6,000 lines in 2 files", escalate: false, at },
    ],
  }));
  const ctx = services.factory.ctx;
  const loop = services.factory.data.loopOrNew(project.id, ctx.now());
  const next = await handleFailure(ctx, project, loop, failing);
  expect(next.consecutiveFailures).toBe(loop.consecutiveFailures);
  return services.factory.data.item(item.id) as FactoryItem;
}

/** A trusted leaf with a blocker, an issue it blocks and one it relates to, synced, with its item. */
async function leafWithLinks() {
  const leaf = fake.addIssue({ title: "CSV export", author: "ann", labels: [FACTORY_LABEL] });
  const blocker = fake.addIssue({ title: "Data model", author: "ann" });
  const blocked = fake.addIssue({ title: "Export docs", author: "ann" });
  const related = fake.addIssue({ title: "Import", author: "ann" });
  fake.linkIssues(blocker.id, leaf.id, "blocks");
  fake.linkIssues(leaf.id, blocked.id, "blocks");
  fake.linkIssues(leaf.id, related.id, "relates");
  await sync();
  await tick();
  expect(itemFor(leaf.sequenceNumber)).toBeDefined();
  return { leaf, blocker, blocked, related, key: `${fake.projectKey}-${leaf.sequenceNumber}` };
}

async function planEpic(number: number): Promise<{ created?: string[] }> {
  const out = (await services.tools.call(
    "plan_epic",
    { number, children: CHILDREN },
    {
      role: "pm",
      sessionId: "pm",
      projectId: project.id,
      caller: "mcp",
      signal: new AbortController().signal,
    },
  )) as { isError?: boolean; text: string };
  expect(out.isError ?? false, out.text).toBe(false);
  return JSON.parse(out.text);
}

const childrenOf = (parentId: number) =>
  [...fake.issues.values()].filter((i) => i.parentId === parentId);
const keyOf = (id: number) => `${fake.projectKey}-${fake.issues.get(id)?.sequenceNumber}`;
/** A child's links as `kind key`, read the way the tracker reports them. */
async function linksOf(number: number): Promise<string[]> {
  const tracker = services.trackers.forProject(project);
  const issue = await tracker?.getIssue(project, {
    number,
    key: `${fake.projectKey}-${number}`,
  });
  return (issue?.links ?? []).map((l) => `${l.kind} ${l.key}`).sort();
}
const columnType = (id: number) =>
  fake.project.columns.find((c) => c.id === fake.issues.get(id)?.columnId)?.stateType;
const commentsOn = (id: number) =>
  fake.entries.filter((e) => e.issueId === id && e.kind === "comment").map((e) => e.body ?? "");

describe("splitting an oversized leaf (CDEN-51)", () => {
  it("proposes a split that waits for a person, then splits the leaf once approved", async () => {
    await setup("software_factory");
    // The tracker follows the factory's items, as the server has it do.
    services.statusMoves.start();
    const { leaf, blocker, blocked, related, key } = await leafWithLinks();
    const failed = await failOnSize(leaf.sequenceNumber);

    // Waiting for a split, not given up: the item stays failed (not closed), the PM is asked.
    expect(failed.stage).toBe("failed");
    expect(failed.split).toMatchObject({ childKeys: [] });
    const notice = pmNotices().find((n) => n.id === splitNoticeId(failed));
    expect((notice?.data as { text?: string } | undefined)?.text).toContain(
      `plan_epic with number ${leaf.sequenceNumber}`,
    );
    expect(pmNotices().some((n) => n.id.startsWith("factory.too-large:"))).toBe(false);
    // Nor on the tracker: the leaf stays started, not put back to do, with no give-up comment.
    await flush();
    expect(columnType(leaf.id)).toBe("started");
    expect(commentsOn(leaf.id).filter((c) => c.includes("software factory gave up"))).toEqual([]);

    const out = await planEpic(leaf.sequenceNumber);
    expect(out.created).toBeUndefined();
    expect(services.inbox.find(breakdownInboxId(project.id, key))?.status).toBe("open");
    expect(childrenOf(leaf.id)).toHaveLength(0);
    expect(itemFor(leaf.sequenceNumber)?.stage).toBe("failed");
    await flush();
    expect(columnType(leaf.id)).toBe("started");
    expect(commentsOn(leaf.id).filter((c) => c.includes("software factory gave up"))).toEqual([]);

    await decideBreakdown(services, project.id, key, { decision: "approve", revision: 1 });
    await flush();

    // The children are under the original, with its links.
    const children = childrenOf(leaf.id);
    expect(children.map((c) => c.title).sort()).toEqual(["Export API", "Export schema"]);
    for (const child of children) {
      const links = await linksOf(child.sequenceNumber);
      expect(links).toContain(`blocked_by ${keyOf(blocker.id)}`);
      expect(links).toContain(`blocks ${keyOf(blocked.id)}`);
      expect(links).toContain(`relates ${keyOf(related.id)}`);
    }
    // The original is a started epic; its item is split, its session stopped, its PR closed.
    expect(columnType(leaf.id)).toBe("started");
    const split = itemFor(leaf.sequenceNumber);
    expect(split?.stage).toBe("split");
    expect(split?.split?.childKeys.sort()).toEqual(children.map((c) => keyOf(c.id)).sort());
    expect(runnerCalls).toContainEqual({
      name: "session.stop",
      sessionId: failed.builderSessionId,
    });
    expect(env.repo.get(failed.builderSessionId as string).status).toBe("stopped");
    const prPath = `/pulls/${failed.pr?.number}`;
    expect(
      env.gh.requests.some(
        (r) =>
          r.method === "PATCH" &&
          r.path.endsWith(prPath) &&
          (r.body as { state?: string } | null)?.state === "closed",
      ),
    ).toBe(true);

    // The children enter intake; the original isn't built, and its branch is never deleted.
    await sync();
    await tick();
    await tick();
    for (const child of children) expect(itemFor(child.sequenceNumber)?.stage).toBeDefined();
    expect(
      services.factory.data
        .items(project.id)
        .filter((i) => i.issue?.number === leaf.sequenceNumber),
    ).toHaveLength(1);
    expect(env.gh.requests.some((r) => r.method === "DELETE" && r.path.includes("/git/refs"))).toBe(
      false,
    );
    expect(runnerCalls.some((c) => "deleteBranch" in c && c.deleteBranch)).toBe(false);
  });

  it("in a dark factory approves the split itself and records the decision", async () => {
    await setup("dark_factory");
    const { leaf, key } = await leafWithLinks();
    await failOnSize(leaf.sequenceNumber);

    const out = await planEpic(leaf.sequenceNumber);
    expect(out.created).toHaveLength(2);
    const decided = services.inbox
      .list({ projectId: project.id })
      .filter((i) => i.title.startsWith("Factory decided: Approve the breakdown of"));
    expect(decided).toHaveLength(1);
    expect(decided[0]?.body).toContain(`under ${key}`);
    expect(childrenOf(leaf.id)).toHaveLength(2);
    expect(itemFor(leaf.sequenceNumber)).toMatchObject({
      stage: "split",
      split: { childKeys: out.created },
    });
  });

  it("moves the split original to started in its status-move chain (CDEN-315)", async () => {
    await setup("dark_factory");
    const { leaf } = await leafWithLinks();
    await failOnSize(leaf.sequenceNumber);
    const tracker = services.trackers.forProject(project);
    if (!tracker) throw new Error("no tracker");
    const order: string[] = [];
    const setStatus = tracker.setStatus.bind(tracker);
    vi.spyOn(tracker, "setStatus").mockImplementation((p, ref, status, opts) => {
      if (ref.number === leaf.sequenceNumber && status === "started") order.push("split move");
      return setStatus(p, ref, status, opts);
    });
    // A move of the same issue already in its chain, held until released.
    let release = () => {};
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const held = services.statusMoves.serialize(project.id, leaf.sequenceNumber, async () => {
      await gate;
      order.push("held move");
    });

    const planned = planEpic(leaf.sequenceNumber);
    await vi.waitFor(() => expect(itemFor(leaf.sequenceNumber)?.stage).toBe("split"));
    await flush();
    // The split got as far as its move, which waits behind the held one.
    expect(order).toEqual([]);
    release();
    await Promise.all([held, planned]);
    expect(order).toEqual(["held move", "split move"]);
  });

  it("keeps today's size failure on a GitHub Issues project", async () => {
    await setup("software_factory", "github");
    // An issue taken in from GitHub Issues: on the code host, no children possible.
    services.factory.data.createItem({
      trust: "trusted",
      projectId: project.id,
      workKey: "issue:7",
      title: "Scaffold the app",
      summary: "",
      source: "issue",
      stage: "building",
      issue: { number: 7, url: "https://github.com/o/r/issues/7", title: "Scaffold the app" },
    });
    const failed = await failOnSize(7);

    expect(failed.stage).toBe("failed");
    expect(failed.split).toBeNull();
    expect(pmNotices().some((n) => n.id.startsWith("factory.too-large:"))).toBe(true);
    expect(pmNotices().some((n) => n.id.startsWith("factory.split:"))).toBe(false);
  });
});

describe("a split item's pull request the code host refused to close (CDEN-294)", () => {
  const CHILD_KEYS = ["CDEN-90", "CDEN-91"];
  const closes = (number: number | undefined) =>
    env.gh.requests.filter(
      (r) =>
        r.method === "PATCH" &&
        r.path.endsWith(`/pulls/${number}`) &&
        (r.body as { state?: string } | null)?.state === "closed",
    ).length;

  /** An item whose size check failed with an open PR, split while the code host refuses once. */
  async function splitRefused(): Promise<{ item: FactoryItem; logs: string[] }> {
    await setup("software_factory");
    const { leaf } = await leafWithLinks();
    const failed = await failOnSize(leaf.sequenceNumber);
    const ctx = services.factory.ctx;
    const logs: string[] = [];
    ctx.log = (message) => logs.push(message);
    vi.spyOn(ctx.codeHost, "closePr").mockRejectedValueOnce(new Error("HTTP 502"));
    const item = await closeAsSplit(ctx, failed, CHILD_KEYS);
    return { item, logs };
  }

  it("keeps the item split and records the close to try again", async () => {
    const { item, logs } = await splitRefused();

    expect(item.stage).toBe("split");
    expect(item.split?.childKeys).toEqual(CHILD_KEYS);
    expect(item.nudges.split_pr_close).toBeDefined();
    expect(services.factory.data.item(item.id)?.nudges.split_pr_close).toBeDefined();
    expect(logs).toContain("factory: close split PR: HTTP 502");
    expect(closes(item.pr?.number)).toBe(0);
  });

  it("closes the PR on a later tick and clears the record", async () => {
    const { item } = await splitRefused();

    await tick();
    expect(closes(item.pr?.number)).toBe(1);
    expect(services.factory.data.item(item.id)?.nudges.split_pr_close).toBeUndefined();
    const close = env.gh.requests.find(
      (r) => r.method === "POST" && r.path.endsWith(`/issues/${item.pr?.number}/comments`),
    );
    expect((close?.body as { body?: string } | undefined)?.body).toContain(
      `split into ${CHILD_KEYS.join(", ")}`,
    );

    // Nothing left to do: a further tick doesn't close it again.
    await tick();
    expect(closes(item.pr?.number)).toBe(1);
  });

  it("keeps the record while the code host still refuses", async () => {
    const { item, logs } = await splitRefused();
    const ctx = services.factory.ctx;
    vi.spyOn(ctx.codeHost, "closePr").mockRejectedValueOnce(new Error("HTTP 503"));

    await closeSplitPrs(ctx, project);
    expect(closes(item.pr?.number)).toBe(0);
    expect(services.factory.data.item(item.id)?.nudges.split_pr_close).toBeDefined();
    expect(logs).toContain(`factory: close split PR #${item.pr?.number}: HTTP 503`);
  });
});
