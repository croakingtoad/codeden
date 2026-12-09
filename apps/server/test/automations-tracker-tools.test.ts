import { join } from "node:path";
import type {
  AutomationTemplate,
  CreateAutomationRequest,
  Project,
  RunAutomationRequest,
  Session,
} from "@codeden/contracts";
import { ImageEngineRegistry } from "@codeden/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureHome } from "../src/paths";
import { automationRoutes } from "../src/routes/automations";
import { errorResponse } from "../src/routes/validate";
import { type AppServices, createServices } from "../src/services/container";
import type { Exec } from "../src/services/exec";
import type { RunnerPort } from "../src/services/runner-port";
import { MemorySecretStore } from "../src/services/secrets";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { TestTracker } from "../src/services/trackers/testing/test-tracker";
import { SettingsStore } from "../src/settings-store";
import { sampleSession } from "./helpers";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * CDEN-37 (FR-A1, FR-A2): automation agents and issue sessions read and file issues through
 * CodeDen's `list_issues` / `get_issue` / `create_issue`, never the tracker's CLI, so they need
 * no tracker credentials. The tools are listed for agents in a project with a tracker of any
 * kind, and not in a project without one. Templates that need a code host or a tracker are
 * offered to, and created for, only the projects that have it.
 */

const noCli: Exec = async () => ({
  code: null,
  stdout: "",
  stderr: "",
  notFound: true,
  timedOut: false,
  path: null,
});

const runner: RunnerPort = {
  isConnected: () => true,
  runnerId: () => "r1",
  providers: () => [],
  mcpProxyUrl: () => null,
  waitForConnection: async () => true,
  request: (async () => ({})) as RunnerPort["request"],
};

const ISSUE_TOOLS = ["list_issues", "get_issue", "create_issue", "comment_on_issue"];

let env: GithubEnv;
let services: AppServices;
let project: Project;
let tt: TestTracker;

const ITSAPLAN_TRACKER: Project["tracker"] = {
  kind: "itsaplan",
  baseUrl: "https://plan.test",
  projectKey: "TT",
  identity: { itsaplanUserId: "u1", username: "codeden", actsAs: "pm" },
  missingLabels: "create",
};

/** By default the GitHub project's tracker is itsaplan; pass `github` for GitHub Issues. */
function setup(trackerKind: "itsaplan" | "github" = "itsaplan"): void {
  tt = new TestTracker({ kind: trackerKind });
  env = createGithubEnv({
    tracker: trackerKind === "github" ? { kind: "github" } : ITSAPLAN_TRACKER,
  });
  project = env.githubProject;
  const paths = ensureHome(join(env.dir, "home"));
  services = createServices({
    db: env.db.db,
    store: env.store,
    settings: new SettingsStore(paths.settings),
    paths,
    runner,
    secrets: new MemorySecretStore(),
    exec: noCli,
    imageEngines: new ImageEngineRegistry([]),
    userHome: env.dir,
    github: { fetch: env.gh.fetch, baseUrl: "https://api.github.test" },
    automations: { rescanMs: 0 },
    trackers: new TrackerRegistry([tt]),
  });
}

function agentSession(projectId: string): Session {
  const session: Session = {
    ...sampleSession,
    id: `s-${Math.random().toString(36).slice(2, 8)}`,
    projectId,
    role: "agent",
    status: "idle",
    cwd: env.dir,
    worktreePath: env.dir,
    branch: "codeden/task",
    baseBranch: "main",
    issue: null,
    pr: null,
  };
  services.sessionRepo.create(session, {
    workspaceMode: "worktree",
    workspaceFallback: null,
    forced: null,
    queuedBehind: [],
  });
  return session;
}

const call = (name: string, args: Record<string, unknown>, session: Session) =>
  services.tools.call(name, args, {
    role: "agent",
    sessionId: session.id,
    projectId: session.projectId,
    caller: "mcp",
    signal: new AbortController().signal,
  });

const listed = (session: Session) =>
  services.tools
    .list("agent", { projectId: session.projectId, sessionId: session.id })
    .map((t) => t.name);

afterEach(async () => {
  services.automations.stop();
  services.github.stop();
  await env.close();
});

describe("issue tools for agent sessions", () => {
  it("lists them for an agent in a project with an itsaplan tracker", () => {
    setup();
    const session = agentSession(project.id);
    expect(listed(session)).toEqual(expect.arrayContaining(ISSUE_TOOLS));
  });

  it("lists them for an agent in a project whose tracker is GitHub Issues", () => {
    setup("github");
    expect(project.tracker?.kind).toBe("github");
    const session = agentSession(project.id);
    expect(listed(session)).toEqual(expect.arrayContaining(ISSUE_TOOLS));
  });

  it("lists the tracker's issues when an agent calls list_issues", async () => {
    setup();
    const session = agentSession(project.id);
    tt.seed(project, { title: "Crash on empty input", body: "Steps: ..." });
    tt.seed(project, { title: "Slow startup", body: "Takes 10s" });
    await services.github.trackerSync.syncProject(project.id);
    const res = await call("list_issues", {}, session);
    expect(res.isError).toBe(false);
    expect(res.text).toContain("Crash on empty input");
    expect(res.text).toContain("Slow startup");
  });

  it("gives agents only these: triage stays the PM's, and the orchestrator gets none", async () => {
    setup();
    const session = agentSession(project.id);
    for (const name of ["triage_issue", "report_triage"]) {
      expect(listed(session)).not.toContain(name);
      const res = await call(name, { number: 1 }, session);
      expect(res.isError).toBe(true);
      expect(res.text).toBe(`Unknown tool: ${name}`);
    }
    // No caller context: only the role filters, so a tracker check can't hide a role mistake.
    const pmOnly = services.tools.list("pm").map((t) => t.name);
    expect(pmOnly).toEqual(
      expect.arrayContaining(["triage_issue", "report_triage", ...ISSUE_TOOLS]),
    );
    const orchestrator = services.tools.list("orchestrator").map((t) => t.name);
    for (const name of ["list_issues", "get_issue", "create_issue", "triage_issue"]) {
      expect(orchestrator).not.toContain(name);
    }
    const agentAll = services.tools.list("agent").map((t) => t.name);
    expect(agentAll).toEqual(expect.arrayContaining(ISSUE_TOOLS));
    expect(agentAll).not.toContain("triage_issue");
    expect(agentAll).not.toContain("report_triage");
  });

  it("hides them from an agent in a project without a tracker", () => {
    setup();
    const session = agentSession(env.localProject.id);
    for (const name of ISSUE_TOOLS) expect(listed(session)).not.toContain(name);
  });

  it("files a finding on the tracker and reads an issue back, with no tracker CLI", async () => {
    setup();
    const session = agentSession(project.id);
    const created = await call(
      "create_issue",
      { title: "Missing test for the parser", body: "Gaps: src/parse.ts", labels: ["testing"] },
      session,
    );
    expect(created.isError).toBe(false);
    const filed = [...(await tt.sync(project, null)).issues];
    expect(filed.map((i) => i.title)).toEqual(["Missing test for the parser"]);

    const seeded = tt.seed(project, { title: "Crash on empty input", body: "Steps: ..." });
    const read = await call("get_issue", { number: seeded.number }, session);
    expect(read.isError).toBe(false);
    expect(read.text).toContain("Crash on empty input");
  });
});

describe("templates a project can't run", () => {
  const get = async (path: string): Promise<AutomationTemplate[]> => {
    const res: Response = await automationRoutes(services).request(path);
    return (await res.json()) as AutomationTemplate[];
  };
  const templates = (projectId: string) => get(`/templates?projectId=${projectId}`);

  it("lists only the templates the project can run when the request names it", async () => {
    setup();
    const all = await get("/templates");
    const ids = (list: AutomationTemplate[]) => list.map((t) => t.id).sort();
    // A project with nothing: no triage (tracker), no stale PR follow-up (code host).
    const local = ids(await templates(env.localProject.id));
    expect(local).not.toContain("issue-triage");
    expect(local).not.toContain("stale-pr-follow-up");
    expect(local).toContain("security-audit");
    // GitHub code host with an itsaplan tracker: everything.
    expect(ids(await templates(project.id))).toEqual(ids(all));
  });

  it("refuses to create an automation for a project from a template it can't run", () => {
    setup();
    const create = (templateId: string) =>
      services.automations.definitions.create({
        templateId,
        projectId: env.localProject.id,
        enabled: false,
      } as CreateAutomationRequest);
    expect(() => create("issue-triage")).toThrow(/needs an issue tracker/);
    expect(() => create("stale-pr-follow-up")).toThrow(/needs a GitHub code host/);
    expect(create("security-audit").templateId).toBe("security-audit");
    expect(
      services.automations.definitions.create({
        templateId: "issue-triage",
        projectId: project.id,
        enabled: false,
      } as CreateAutomationRequest).templateId,
    ).toBe("issue-triage");
  });

  it("answers POST /api/automations for such a template with a 400 template_unavailable", async () => {
    setup();
    const app = automationRoutes(services).onError((e, c) => errorResponse(e, c));
    const res = await app.request("/", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        templateId: "issue-triage",
        projectId: env.localProject.id,
        enabled: false,
      }),
    });
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("template_unavailable");
  });
});

describe("all-projects automations in a project their template can't run (CDEN-131)", () => {
  const PROMPT = { type: "start_session" as const, prompt: "Do the thing" };

  /** Stand in for the session service: count starts, and join so no runner is needed. */
  function stubStarts() {
    return vi
      .spyOn(services.sessions, "start")
      .mockResolvedValue({ status: "joined", sessionId: "s-existing" });
  }

  function allProjects(templateId: string | null): string {
    const created = services.automations.definitions.create({
      ...(templateId ? { templateId } : { name: "Custom", trigger: { type: "manual" } }),
      // The template's own action may be triage; a session action keeps the run on one path.
      action: PROMPT,
      enabled: true,
    } as CreateAutomationRequest);
    return created.id;
  }

  const run = (automationId: string, projectId: string) =>
    services.automations.run(automationId, { projectId } as RunAutomationRequest);

  const runsIn = (automationId: string, projectId: string) =>
    services.automations.runs.list({ automationId, projectId });

  it.each([
    ["a code host", "stale-pr-follow-up"],
    ["an issue tracker", "issue-triage"],
  ])("skips a project without %s and runs in one with it", async (_need, templateId) => {
    setup();
    const start = stubStarts();
    const id = allProjects(templateId);

    const skipped = await run(id, env.localProject.id);
    expect(skipped.status).toBe("skipped");
    expect(start).not.toHaveBeenCalled();
    const recorded = runsIn(id, env.localProject.id);
    expect(recorded).toHaveLength(1);
    expect(recorded[0]).toMatchObject({ status: "skipped", skipReason: "unsupported_project" });
    expect(recorded[0]?.sessionId).toBeNull();

    // GitHub code host with an itsaplan tracker: the run goes ahead.
    expect((await run(id, project.id)).status).toBe("joined");
    expect(start).toHaveBeenCalledTimes(1);
    expect(runsIn(id, project.id).map((r) => r.skipReason)).toEqual([null]);
  });

  it("runs automations without a template, and project-specific ones, as before", async () => {
    setup();
    const start = stubStarts();
    const custom = allProjects(null);
    expect((await run(custom, env.localProject.id)).status).toBe("joined");

    const forGithub = services.automations.definitions.create({
      templateId: "stale-pr-follow-up",
      projectId: project.id,
      action: PROMPT,
      enabled: true,
    } as CreateAutomationRequest);
    expect((await run(forGithub.id, project.id)).status).toBe("joined");
    expect(start).toHaveBeenCalledTimes(2);
  });

  it("runs a project-specific template automation after its project loses what the template needs (CDEN-152)", async () => {
    setup();
    const start = stubStarts();
    const triage = services.automations.definitions.create({
      templateId: "issue-triage",
      projectId: project.id,
      action: PROMPT,
      enabled: true,
    } as CreateAutomationRequest);

    // The project drops its tracker after the automation was made for it.
    env.store.append([
      {
        type: "project.updated",
        sessionId: null,
        payload: { project: { ...project, tracker: null } },
      },
    ]);
    expect(services.projects.get(project.id)?.tracker).toBeNull();

    expect((await run(triage.id, project.id)).status).toBe("joined");
    expect(start).toHaveBeenCalledTimes(1);
    expect(runsIn(triage.id, project.id).map((r) => r.skipReason)).toEqual([null]);
  });
});
