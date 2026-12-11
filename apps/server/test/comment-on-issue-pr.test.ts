import { join } from "node:path";
import type { Project, Role, Session } from "@codeden/contracts";
import { ImageEngineRegistry } from "@codeden/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureHome } from "../src/paths";
import { type AppServices, createServices } from "../src/services/container";
import type { Exec } from "../src/services/exec";
import type { RunnerPort } from "../src/services/runner-port";
import { MemorySecretStore } from "../src/services/secrets";
import { CODEDEN_COMMENT_MARKER } from "../src/services/trackers/github/issues";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { TestTracker } from "../src/services/trackers/testing/test-tracker";
import { SettingsStore } from "../src/settings-store";
import { sampleSession } from "./helpers";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * CDEN-113: `comment_on_issue` in a project whose tracker has no native PR linking (itsaplan,
 * here `TestTracker`) comments a PR number on the PR on the code host, never on the tracker
 * issue that shares the number. Issue numbers still go to the tracker, and a GitHub Issues
 * project behaves as before.
 */

/** `gh auth token` prints the fake GitHub's token; nothing else is installed. */
const ghSignedIn: Exec = async (command, args) =>
  command === "gh" && args[0] === "auth"
    ? { code: 0, stdout: "tok-1\n", stderr: "", notFound: false, timedOut: false, path: "gh" }
    : { code: null, stdout: "", stderr: "", notFound: true, timedOut: false, path: null };

const runner: RunnerPort = {
  isConnected: () => true,
  runnerId: () => "r1",
  providers: () => [],
  mcpProxyUrl: () => null,
  waitForConnection: async () => true,
  request: (async () => ({})) as RunnerPort["request"],
};

let env: GithubEnv;
let services: AppServices;
let project: Project;

function setup(trackers?: TrackerRegistry, tracker?: Project["tracker"]): void {
  env = createGithubEnv(tracker ? { tracker } : {});
  project = env.githubProject;
  const paths = ensureHome(join(env.dir, "home"));
  services = createServices({
    db: env.db.db,
    store: env.store,
    settings: new SettingsStore(paths.settings),
    paths,
    runner,
    secrets: new MemorySecretStore(),
    exec: ghSignedIn,
    imageEngines: new ImageEngineRegistry([]),
    userHome: env.dir,
    github: { fetch: env.gh.fetch, baseUrl: "https://api.github.test" },
    automations: { rescanMs: 0 },
    ...(trackers ? { trackers } : {}),
  });
}

function agentSession(patch: Partial<Session>): Session {
  const session: Session = {
    ...sampleSession,
    id: `s-${Math.random().toString(36).slice(2, 8)}`,
    projectId: project.id,
    role: "agent",
    status: "idle",
    cwd: env.dir,
    worktreePath: env.dir,
    branch: "codeden/task",
    baseBranch: "main",
    issue: null,
    pr: null,
    ...patch,
  };
  services.sessionRepo.create(session, {
    workspaceMode: "worktree",
    workspaceFallback: null,
    forced: null,
    queuedBehind: [],
  });
  return session;
}

async function comment(
  args: Record<string, unknown>,
  ctx: { role?: Role; sessionId?: string } = {},
) {
  return services.tools.call("comment_on_issue", args, {
    role: ctx.role ?? "pm",
    sessionId: ctx.sessionId ?? "pm-test",
    projectId: project.id,
    caller: "mcp",
    signal: new AbortController().signal,
  });
}

/** The bodies posted on the code host's issue/PR `number`. */
const onHost = (number: number) => env.gh.issues.get(number)?.comments.map((c) => c.body) ?? [];

afterEach(async () => {
  services.automations.stop();
  services.github.stop();
  await env.close();
});

describe("comment_on_issue where the tracker has no native PR linking", () => {
  let tt: TestTracker;
  const prUrl = (n: number) => `https://github.com/acme/widgets/pull/${n}`;

  function setupTracker(): void {
    tt = new TestTracker();
    setup(new TrackerRegistry([tt]), {
      kind: "itsaplan",
      baseUrl: "https://plan.test",
      projectKey: "TT",
      identity: { itsaplanUserId: "u1", username: "codeden", actsAs: "pm" },
      missingLabels: "create",
    });
  }

  it("comments the session's PR on the code host when the session has no issue", async () => {
    setupTracker();
    // TT-1 and PR #1 share the number: the comment must not land on TT-1.
    const issue = tt.seed(project, { title: "Unrelated" });
    const pr = env.gh.addPr("codeden/task");
    await services.github.syncNow(project.id);
    await services.github.trackerSync.syncProject(project.id);
    expect(pr.number).toBe(issue.number);
    const session = agentSession({
      pr: { number: pr.number, url: prUrl(pr.number), state: "open" },
    });

    const res = await comment(
      { body: "Ready for review" },
      { role: "agent", sessionId: session.id },
    );
    expect(res.isError).toBe(false);
    expect(res.text).toContain(`Commented on PR #${pr.number}`);
    const posted = onHost(pr.number)[0];
    expect(posted).toContain("Ready for review");
    // Every CodeDen comment is marked, and an agent's carries its session (CDEN-123).
    expect(posted).toContain(CODEDEN_COMMENT_MARKER);
    expect(posted).toContain(`CodeDen session \`${session.id}\``);
    expect((await tt.getIssue(project, issue)).recentComments).toEqual([]);
  });

  it("comments an explicit PR number (a PR in the projection) on the code host", async () => {
    setupTracker();
    env.gh.addIssue(); // #1 on GitHub is an issue nobody tracks; the PR is #2
    const pr = env.gh.addPr("codeden/other");
    await services.github.syncNow(project.id);
    expect(services.github.data.pr(project.id, pr.number)).toBeDefined();

    const res = await comment({ number: pr.number, body: "Looks good" });
    expect(res.isError).toBe(false);
    expect(res.text).toContain(`Commented on PR #${pr.number}`);
    expect(onHost(pr.number)).toEqual([expect.stringContaining("Looks good")]);
    expect(onHost(pr.number)[0]).toContain(CODEDEN_COMMENT_MARKER);
  });

  it("comments a tracker issue the projection lacks on the issue, not on the PR sharing its number (CDEN-122)", async () => {
    setupTracker();
    // TT-1 exists on the tracker but is not synced yet; PR #1 is in the projection. `syncNow`
    // also syncs the project's own tracker (CDEN-121), so the issue is filed after it.
    const pr = env.gh.addPr("codeden/other");
    await services.github.syncNow(project.id);
    const issue = tt.seed(project, { title: "Not synced yet" });
    expect(pr.number).toBe(issue.number);
    expect(services.github.data.issue(project.id, issue.number)).toBeUndefined();
    const viaPort = vi.spyOn(services.orchestration.issues, "comment");

    const res = await comment({ number: issue.number, body: "On the issue" });
    expect(res.isError).toBe(false);
    expect(res.text).toContain(`Commented on ${issue.key}`);
    expect(viaPort).toHaveBeenCalledWith(
      expect.objectContaining({ id: project.id }),
      issue.number,
      expect.stringContaining("On the issue"),
      issue.key,
    );
    expect((await tt.getIssue(project, issue)).recentComments.map((c) => c.body)).toEqual([
      "On the issue",
    ]);
    expect(onHost(pr.number)).toEqual([]);

    // `pr: true` still reaches the PR.
    expect((await comment({ number: pr.number, pr: true, body: "On the PR" })).text).toContain(
      `Commented on PR #${pr.number}`,
    );
    expect(onHost(pr.number)).toEqual([expect.stringContaining("On the PR")]);
  });

  it("refuses a PR number the tracker cannot check, instead of guessing (CDEN-122)", async () => {
    setupTracker();
    const pr = env.gh.addPr("codeden/other");
    await services.github.syncNow(project.id);
    tt.getIssue = async () => {
      throw new Error("tracker offline");
    };

    const res = await comment({ number: pr.number, body: "Which?" });
    expect(res.isError).toBe(true);
    expect(res.text).toContain("pass pr: true");
    expect(onHost(pr.number)).toEqual([]);
  });

  it("asks which one when the number is both a synced issue and a PR, and follows `pr`", async () => {
    setupTracker();
    const issue = tt.seed(project, { title: "Shares the number" });
    const pr = env.gh.addPr("codeden/both");
    await services.github.syncNow(project.id);
    await services.github.trackerSync.syncProject(project.id);

    const ambiguous = await comment({ number: pr.number, body: "Which?" });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.text).toContain("pass pr: true");
    expect(onHost(pr.number)).toEqual([]);

    expect((await comment({ number: pr.number, pr: true, body: "On the PR" })).text).toContain(
      `PR #${pr.number}`,
    );
    expect(onHost(pr.number)).toEqual([expect.stringContaining("On the PR")]);

    expect((await comment({ number: issue.number, pr: false, body: "On the issue" })).text).toBe(
      `Commented on ${issue.key}: ${(await tt.getIssue(project, issue)).recentComments[0]?.url}`,
    );
    const after = await tt.getIssue(project, issue);
    expect(after.recentComments.map((c) => c.body)).toEqual(["On the issue"]);
  });

  it("still comments an explicit issue number on the tracker issue", async () => {
    setupTracker();
    const issue = tt.seed(project, { title: "Crash on save" });
    await services.github.trackerSync.syncProject(project.id);

    const res = await comment({ number: issue.number, body: "On it" });
    expect(res.isError).toBe(false);
    expect(res.text).toContain(`Commented on ${issue.key}`);
    expect((await tt.getIssue(project, issue)).recentComments.map((c) => c.body)).toEqual([
      "On it",
    ]);
    expect(env.gh.requests.filter((r) => r.path.includes("/comments"))).toEqual([]);
  });

  it("prefers the session's issue over its PR, on the tracker", async () => {
    setupTracker();
    const issue = tt.seed(project, { title: "The task" });
    const pr = env.gh.addPr("codeden/task");
    await services.github.trackerSync.syncProject(project.id);
    const session = agentSession({
      issue: { number: issue.number, key: issue.key, url: "https://plan.test/TT-1" },
      pr: { number: pr.number, url: prUrl(pr.number), state: "open" },
    });

    const res = await comment({ body: "Progress" }, { role: "agent", sessionId: session.id });
    expect(res.text).toContain(`Commented on ${issue.key}`);
    expect((await tt.getIssue(project, issue)).recentComments[0]?.body).toContain("Progress");
    expect(onHost(pr.number)).toEqual([]);
  });

  it("uses `pr` without a number to pick the session's PR or issue, and refuses what it lacks (CDEN-123)", async () => {
    setupTracker();
    const issue = tt.seed(project, { title: "The task" });
    const pr = env.gh.addPr("codeden/task");
    await services.github.trackerSync.syncProject(project.id);
    const both = agentSession({
      issue: { number: issue.number, key: issue.key, url: "https://plan.test/TT-1" },
      pr: { number: pr.number, url: prUrl(pr.number), state: "open" },
    });

    const onPr = await comment(
      { pr: true, body: "On the PR" },
      { role: "agent", sessionId: both.id },
    );
    expect(onPr.text).toContain(`Commented on PR #${pr.number}`);
    const posted = onHost(pr.number)[0];
    expect(posted).toContain("On the PR");
    expect(posted).toContain(CODEDEN_COMMENT_MARKER);
    expect(posted).toContain(`CodeDen session \`${both.id}\``);

    const onIssue = await comment(
      { pr: false, body: "On the issue" },
      { role: "agent", sessionId: both.id },
    );
    expect(onIssue.text).toContain(`Commented on ${issue.key}`);
    expect((await tt.getIssue(project, issue)).recentComments.map((c) => c.body)).toEqual([
      expect.stringContaining("On the issue"),
    ]);

    const issueOnly = agentSession({
      issue: { number: issue.number, key: issue.key, url: "https://plan.test/TT-1" },
    });
    const refused = await comment(
      { pr: true, body: "Nowhere" },
      { role: "agent", sessionId: issueOnly.id },
    );
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("has no PR");

    const prOnly = agentSession({
      pr: { number: pr.number, url: prUrl(pr.number), state: "open" },
    });
    const noIssue = await comment(
      { pr: false, body: "Nowhere" },
      { role: "agent", sessionId: prOnly.id },
    );
    expect(noIssue.isError).toBe(true);
    expect(noIssue.text).toContain("has no issue");
    expect(onHost(pr.number)).toHaveLength(1);
  });
});

describe("comment_on_issue in a GitHub Issues project (parity)", () => {
  it("posts every number, issue or PR, on GitHub as before, and ignores `pr`", async () => {
    setup();
    const issue = env.gh.addIssue({ title: "Bug" });
    const pr = env.gh.addPr("codeden/task");
    await services.github.syncNow(project.id);

    expect((await comment({ number: issue.number, body: "On the issue" })).text).toContain(
      `Commented on #${issue.number}`,
    );
    expect((await comment({ number: pr.number, body: "On the PR" })).text).toContain(
      `Commented on #${pr.number}`,
    );
    expect((await comment({ number: pr.number, pr: false, body: "Still the PR" })).text).toContain(
      `Commented on #${pr.number}`,
    );
    const session = agentSession({
      pr: {
        number: pr.number,
        url: `https://github.com/acme/widgets/pull/${pr.number}`,
        state: "open",
      },
    });
    expect(
      (await comment({ body: "From the session" }, { role: "agent", sessionId: session.id })).text,
    ).toContain(`Commented on #${pr.number}`);

    expect(onHost(issue.number)).toEqual([expect.stringContaining("On the issue")]);
    expect(onHost(pr.number)).toEqual([
      expect.stringContaining("On the PR"),
      expect.stringContaining("Still the PR"),
      expect.stringContaining("From the session"),
    ]);
  });
});
