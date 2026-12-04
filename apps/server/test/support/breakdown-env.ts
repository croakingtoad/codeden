import { join } from "node:path";
import type { Project } from "@codeden/contracts";
import { ImageEngineRegistry } from "@codeden/providers";
import { vi } from "vitest";
import { ensureHome } from "../../src/paths";
import { type AppServices, createServices } from "../../src/services/container";
import type { RunnerPort } from "../../src/services/runner-port";
import { MemorySecretStore } from "../../src/services/secrets";
import { breakdownInboxId } from "../../src/services/trackers/breakdown-approval";
import { ItsaplanTracker } from "../../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../../src/services/trackers/registry";
import { SettingsStore } from "../../src/settings-store";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanTracker } from "../fakes/itsaplan";
import { createGithubEnv, type GithubEnv } from "./github-env";

/**
 * A project on the fake itsaplan with real services over SQLite, for the breakdown approval
 * suites (FR-L8): propose through plan_epic, decide, and read the fake's issues and the inbox.
 */

const runner: RunnerPort = {
  isConnected: () => true,
  runnerId: () => "r1",
  providers: () => [],
  mcpProxyUrl: () => null,
  waitForConnection: async () => true,
  request: (async () => ({})) as RunnerPort["request"],
};

export const BREAKDOWN_CHILDREN = [
  { title: "Schema", body: "Add the table.", checklist: ["migration is additive"], type: "task" },
  { title: "API", body: "Serve it.", checklist: [], type: "feature", blockedBy: [0] },
];

export function createBreakdownEnv() {
  const fake = new FakeItsaplan();
  const env: GithubEnv = createGithubEnv({ tracker: itsaplanTracker(fake) });
  let project: Project = env.githubProject;
  const paths = ensureHome(join(env.dir, "home"));
  const secrets = new MemorySecretStore();
  void secrets.set("itsaplan.token", fake.key);
  const tracker = new ItsaplanTracker({
    secrets,
    savedBaseUrl: () => FAKE_ITSAPLAN_URL,
    fetch: fake.fetch,
  });
  const services = createServices({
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
    trackers: new TrackerRegistry([tracker]),
  });
  const toPm = vi.fn(async () => ({ status: "queued" }));
  services.orchestration.messagePm = toPm as unknown as AppServices["orchestration"]["messagePm"];

  /** Call plan_epic as the PM; the raw tool result. */
  const planEpic = async (
    number: number,
    children: unknown[] = BREAKDOWN_CHILDREN,
    extend?: boolean,
  ) =>
    (await services.tools.call(
      "plan_epic",
      { number, children, extend },
      {
        role: "pm",
        sessionId: "pm",
        projectId: project.id,
        caller: "mcp",
        signal: new AbortController().signal,
      },
    )) as { isError?: boolean; text: string };

  return {
    env,
    fake,
    tracker,
    services,
    toPm,
    get project() {
      return project;
    },
    setMode(mode: Project["autonomyMode"]): void {
      project = { ...project, autonomyMode: mode };
      env.store.append([{ type: "project.updated", sessionId: null, payload: { project } }]);
    },
    planEpic,
    /** plan_epic that must succeed; its parsed result. */
    async propose(number: number, children: unknown[] = BREAKDOWN_CHILDREN) {
      const out = await planEpic(number, children);
      if (out.isError) throw new Error(`plan_epic failed: ${out.text}`);
      return JSON.parse(out.text) as { revision: number; created?: string[] };
    },
    /** An epic in the fake, and its key. */
    epic() {
      const issue = fake.addIssue({ title: "Export" });
      return { issue, key: `${fake.projectKey}-${issue.sequenceNumber}` };
    },
    children: (parentId: number) =>
      [...fake.issues.values()].filter((i) => i.parentId === parentId),
    card: (key: string) => services.inbox.find(breakdownInboxId(project.id, key)),
    /** The factory decisions recorded for breakdowns. */
    factoryDecisions: () =>
      services.inbox
        .list({ projectId: project.id })
        .filter((i) => i.title.startsWith("Factory decided: Approve the breakdown of")),
    async close() {
      services.automations.stop();
      services.github.stop();
      await env.close();
    },
  };
}

export type BreakdownEnv = ReturnType<typeof createBreakdownEnv>;
