import { join } from "node:path";
import type { Project, Session } from "@codeden/contracts";
import { ImageEngineRegistry } from "@codeden/providers";
import { afterEach, describe, expect, it } from "vitest";
import { ensureHome } from "../src/paths";
import { type AppServices, createServices } from "../src/services/container";
import type { RunnerPort } from "../src/services/runner-port";
import { MemorySecretStore } from "../src/services/secrets";
import type { SessionLauncher } from "../src/services/sessions/launcher";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { SettingsStore } from "../src/settings-store";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanTracker } from "./fakes/itsaplan";
import { sampleSession } from "./helpers";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * CDEN-192: the container tells the launcher which projects have checklists, and the launcher
 * passes that to `codedenSystemPrompt`, so only an itsaplan agent is told about `update_checklist`.
 * prompts.test.ts calls `codedenSystemPrompt` directly; this goes through the real container.
 */

const runner: RunnerPort = {
  isConnected: () => true,
  runnerId: () => "r1",
  providers: () => [],
  mcpProxyUrl: () => null,
  waitForConnection: async () => true,
  request: (async () => ({})) as RunnerPort["request"],
};

/** The adapter over the in-process fake itsaplan, signed in with the fake's key. */
function adapterOver(fake: FakeItsaplan): ItsaplanTracker {
  const secrets = new MemorySecretStore();
  void secrets.set("itsaplan.token", fake.key);
  return new ItsaplanTracker({ secrets, savedBaseUrl: () => FAKE_ITSAPLAN_URL, fetch: fake.fetch });
}

describe("the launcher's update_checklist prompt line (CDEN-192)", () => {
  let env: GithubEnv;
  let services: AppServices;
  let project: Project;

  function setup(onItsaplan: boolean): void {
    const fake = new FakeItsaplan();
    env = createGithubEnv(onItsaplan ? { tracker: itsaplanTracker(fake) } : {});
    project = env.githubProject;
    const paths = ensureHome(join(env.dir, "home"));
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
      ...(onItsaplan ? { trackers: new TrackerRegistry([adapterOver(fake)]) } : {}),
    });
  }

  /** The agent session's system prompt, as the container's own launcher builds it. */
  function agentPrompt(): string {
    const session: Session = {
      ...sampleSession,
      id: "s-checklists",
      projectId: project.id,
      role: "agent",
      worktreePath: env.dir,
    };
    // The container hands its launcher only to services, so read it from the session service.
    const { launcher } = (services.sessions as unknown as { deps: { launcher: SessionLauncher } })
      .deps;
    return launcher.sessionOptions(session).systemPrompt ?? "";
  }

  afterEach(async () => {
    services.automations.stop();
    services.github.stop();
    await env.close();
  });

  it("names update_checklist to an agent in an itsaplan project", () => {
    setup(true);
    expect(agentPrompt()).toContain("`update_checklist`");
  });

  it("leaves it out for an agent in a GitHub Issues project", () => {
    setup(false);
    const prompt = agentPrompt();
    expect(prompt).not.toBe("");
    expect(prompt).not.toContain("`update_checklist`");
  });
});
