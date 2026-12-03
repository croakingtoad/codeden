import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  FactoryLimits,
  Project,
  type ProviderInfo,
  type Role,
  type RunnerCommandName,
  type RunnerCommandOf,
  TrackerIssue,
} from "@codeden/contracts";
import { ImageEngineRegistry } from "@codeden/providers";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ensureHome } from "../src/paths";
import { type AppServices, createServices } from "../src/services/container";
import type { Exec } from "../src/services/exec";
import { TYPE_LABEL } from "../src/services/factory/classify";
import { FACTORY_LABEL } from "../src/services/factory/intake";
import type { RunnerPort } from "../src/services/runner-port";
import { MemorySecretStore } from "../src/services/secrets";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { TestTracker } from "../src/services/trackers/testing/test-tracker";
import { SettingsStore } from "../src/settings-store";
import { createGithubEnv, type GithubEnv } from "./support/github-env";
import { waitUntil } from "./support/harness";

/**
 * FR-S12, PRD §8: a project whose issues live in `TestTracker`, registered in the tracker
 * registry the way a real adapter is (`docs/trackers.md`), runs through the real service
 * container: the PM issue tools, and an `issue.opened` automation fired by `TrackerSync`.
 * Only GitHub (the code host) and the runner are faked, as neighbouring tests fake them.
 */

const P = "p-tt";
const ts = "2026-12-01T10:00:00.000Z";
const FAKE: ProviderInfo = {
  id: "fake",
  displayName: "Fake",
  capabilities: {
    resume: true,
    steer: true,
    interrupt: true,
    approvals: true,
    userQuestions: true,
    subagents: false,
    rollback: false,
    fork: false,
    images: false,
    planMode: false,
    reasoningEffort: false,
    mcp: true,
    skills: false,
  },
  models: [],
};

const nothingInstalled: Exec = async () => ({
  code: null,
  stdout: "",
  stderr: "",
  notFound: true,
  timedOut: false,
  path: null,
});

let env: GithubEnv;
let tt: TestTracker;
let services: AppServices;
let project: Project;
let commands: Array<RunnerCommandOf<RunnerCommandName>>;

/** A connected runner with the Fake provider that accepts every command. */
function runner(): RunnerPort {
  return {
    isConnected: () => true,
    runnerId: () => "r1",
    providers: () => [FAKE],
    mcpProxyUrl: () => null,
    waitForConnection: async () => true,
    request: (async (command: RunnerCommandOf<RunnerCommandName>) => {
      commands.push(command);
      if (command.name === "workspace.prepare") {
        return { cwd: command.path ?? env.dir, branch: command.branch ?? null, created: true };
      }
      if (command.name === "session.start") return { resumeToken: null };
      return {};
    }) as RunnerPort["request"],
  };
}

async function tool(name: string, args: Record<string, unknown>): Promise<unknown> {
  const res = await services.tools.call(name, args, {
    role: "pm" as Role,
    sessionId: "pm-test",
    projectId: P,
    caller: "mcp",
    signal: new AbortController().signal,
  });
  if (res.isError) throw new Error(res.text);
  try {
    return JSON.parse(res.text);
  } catch {
    return res.text;
  }
}

const synced = () => services.github.trackerSync.syncProject(P);

beforeEach(() => {
  env = createGithubEnv();
  commands = [];
  tt = new TestTracker();
  const paths = ensureHome(join(env.dir, "home"));
  services = createServices({
    db: env.db.db,
    store: env.store,
    settings: new SettingsStore(paths.settings),
    paths,
    runner: runner(),
    secrets: new MemorySecretStore(),
    exec: nothingInstalled,
    imageEngines: new ImageEngineRegistry([]),
    userHome: env.dir,
    github: { fetch: env.gh.fetch, baseUrl: "https://api.github.test" },
    automations: { rescanMs: 0 },
    trackers: new TrackerRegistry([tt]),
  });
  project = Project.parse({
    id: P,
    kind: "github",
    github: {
      owner: "acme",
      repo: "app",
      remoteUrl: "https://github.com/acme/app.git",
      defaultBranch: "main",
    },
    tracker: {
      kind: "itsaplan",
      baseUrl: "https://plan.test",
      projectKey: "TT",
      identity: { itsaplanUserId: "u1", username: "codeden", actsAs: "pm" },
      missingLabels: "create",
    },
    name: "App",
    slug: "app",
    path: join(env.dir, "app"),
    isGitRepo: true,
    defaultBranch: "main",
    defaultProvider: "fake",
    autonomy: null,
    autonomyMode: "assisted",
    factoryLimits: FactoryLimits.parse({}),
    timezone: null,
    createdAt: ts,
    updatedAt: ts,
    archivedAt: null,
  });
  env.store.append([{ type: "project.created", sessionId: null, payload: { project } }]);
});

afterEach(async () => {
  services.automations.stop();
  await env.close();
});

describe("a project on TestTracker, through the real services", () => {
  it("resolves its tracker from the registry and syncs its issues through TrackerSync", async () => {
    expect(services.trackers.forProject(project)).toBe(tt);
    tt.seed(project, { title: "Crash on save", labels: ["bug"], author: "ann" });
    await synced();
    const types = env.events.map((e) => e.type);
    expect(types).toContain("tracker.synced");
    expect(types).not.toContain("issue.opened");
  });

  it("runs the PM issue tools against the tracker: list, get, create and comment", async () => {
    const seeded = tt.seed(project, { title: "Crash on save", body: "Steps", labels: ["bug"] });
    tt.addComment(project, seeded, "bo", "Seen it too");
    await synced();

    const listed = (await tool("list_issues", {})) as { count: number; issues: TrackerIssue[] };
    expect(listed.count).toBe(1);
    expect(listed.issues[0]).toMatchObject({
      key: seeded.key,
      tracker: "itsaplan",
      labels: ["bug"],
    });
    expect((await tool("list_issues", { labels: ["feature"] })) as object).toMatchObject({
      count: 0,
    });

    const got = (await tool("get_issue", { number: seeded.number })) as {
      key: string;
      recentComments: Array<{ body: string }>;
    };
    expect(got.key).toBe(seeded.key);
    expect(got.recentComments.map((c) => c.body)).toEqual(["Seen it too"]);

    const created = TrackerIssue.parse(
      await tool("create_issue", { title: "Add export", body: "As CSV", labels: ["feature"] }),
    );
    expect(created).toMatchObject({
      tracker: "itsaplan",
      title: "Add export",
      labels: ["feature"],
    });
    expect(created.key).toBe(`TT-${created.number}`);
    const inTracker = await tt.getIssue(project, { number: created.number, key: created.key });
    expect(inTracker).toMatchObject({ title: "Add export", body: "As CSV", author: "codeden" });

    const commented = await tool("comment_on_issue", { number: seeded.number, body: "On it" });
    expect(commented).toContain(seeded.key);
    const after = await tt.getIssue(project, seeded);
    expect(after.recentComments.map((c) => c.body)).toEqual(["Seen it too", "On it"]);

    // Nothing reached GitHub: the code host only serves code.
    expect(env.gh.requests.filter((r) => r.path.includes("/issues")).map((r) => r.path)).toEqual(
      [],
    );
  });

  it("fires an issue.opened automation from an issue opened in the tracker", async () => {
    // The silent first import: its baseline is the newest issue's time, on the tracker's clock.
    tt.seed(project, { title: "Older issue" });
    await synced();
    const automation = services.automations.definitions.create({
      projectId: P,
      name: "Look at new issues",
      trigger: { type: "event", event: "issue.opened" },
      action: { type: "message_pm", message: "New issue {{issue.number}}: {{issue.title}}" },
      enabled: true,
    });
    services.automations.start();

    const opened = tt.seed(project, { title: "Export is slow", author: "ann" });
    await synced();
    const event = env.events.find((e) => e.type === "issue.opened");
    expect(event?.payload).toMatchObject({
      issue: { projectId: P, tracker: "itsaplan", number: opened.number, key: opened.key },
    });

    // The run hands the issue to the project's PM, who hears about it in a message.
    const run = await waitUntil(() => {
      const latest = services.automations.runs.list({ automationId: automation.id })[0];
      return latest?.status === "completed" ? latest : undefined;
    });
    const pm = services.orchestration.roles.find("pm", P);
    expect(run).toMatchObject({
      projectId: P,
      triggeredBy: "event",
      issueNumber: opened.number,
      sessionId: pm?.id,
      error: null,
    });
    const sent = commands.find((c) => c.name === "session.send");
    expect(JSON.stringify(sent)).toContain(`New issue ${opened.number}: Export is slow`);
  });
});

describe("a factory item from a TestTracker issue", () => {
  it("takes the issue in, classifies it and starts its builder", async () => {
    mkdirSync(join(project.path, ".codeden"), { recursive: true });
    writeFileSync(join(project.path, ".codeden", "VISION.md"), "# Vision\n\nMake the app.\n");
    tt.seed(project, { title: "Older issue", author: "ann" });
    await synced();
    await services.factory.setMode(P, {
      mode: "software_factory",
      // ann is a login on the project's tracker (itsaplan); a bare name would be GitHub's.
      limits: FactoryLimits.parse({ trustedAuthors: ["itsaplan:ann"], dailyBudget: { usd: 10 } }),
    });

    // Labelled for the factory: TestTracker's clock runs before the factory was switched on.
    const issue = tt.seed(project, {
      title: "Fix the export button",
      body: "It does nothing",
      labels: ["bug", FACTORY_LABEL],
      author: "ann",
    });
    await synced();
    const item = await waitUntil(async () => {
      await services.factory.tick(P);
      return (await services.factory.status(P)).inProgress[0];
    });

    expect(item).toMatchObject({
      workKey: `issue:${issue.number}`,
      source: "issue",
      trust: "trusted",
      author: "ann",
      type: "bug",
      stage: "building",
      issue: { number: issue.number, title: "Fix the export button" },
    });
    expect(item.issue?.url).toBe(tt.issueUrl(project, issue));
    const builder = item.sessionId ? services.sessionRepo.find(item.sessionId)?.session : undefined;
    expect(builder).toMatchObject({ projectId: P, role: "agent" });
    expect(builder?.issue?.number).toBe(issue.number);
    expect(commands.map((c) => c.name)).toContain("session.start");

    // CDEN-83: the factory's write-back (type label, "classified as" comment) lands in the
    // project's tracker, written as the tracker's own account; GitHub gets no issue writes.
    const inTracker = await tt.getIssue(project, issue);
    expect(inTracker.labels).toEqual(expect.arrayContaining([FACTORY_LABEL, TYPE_LABEL.bug]));
    const classified = inTracker.recentComments.find((c) => c.body.includes("classified as"));
    expect(classified).toMatchObject({ author: await tt.viewerLogin(project) });
    expect(classified?.body).toContain("classified as a **bug**");
    const writes = env.gh.requests.filter((r) => r.method !== "GET" && r.path.includes("/issues"));
    expect(writes.map((r) => `${r.method} ${r.path}`)).toEqual([]);
  });
});
