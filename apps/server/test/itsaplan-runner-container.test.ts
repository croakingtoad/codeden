import { join } from "node:path";
import { ImageEngineRegistry } from "@codeden/providers";
import { afterEach, describe, expect, it } from "vitest";
import { ensureHome } from "../src/paths";
import { type AppServices, createServices } from "../src/services/container";
import type { RunnerPort } from "../src/services/runner-port";
import { MemorySecretStore } from "../src/services/secrets";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { SettingsStore } from "../src/settings-store";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanTracker } from "./fakes/itsaplan";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * CDEN-162: the claim loop stopped by an endpoint URL (409) starts again when the user saves the
 * itsaplan connection, through the container's wiring (`onKeyChanged` → `settingsChanged()`),
 * not by calling the runner directly.
 */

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

afterEach(async () => {
  services.automations.stop();
  services.github.stop();
  await env.close();
});

describe("itsaplan runner in the container", () => {
  it("saving the connection again restarts a claim loop stopped by an endpoint URL", async () => {
    const fake = new FakeItsaplan();
    env = createGithubEnv({ tracker: itsaplanTracker(fake) });
    const paths = ensureHome(join(env.dir, "home"));
    const settings = new SettingsStore(paths.settings);
    settings.update({ integrations: { itsaplan: { baseUrl: FAKE_ITSAPLAN_URL } } });
    const secrets = new MemorySecretStore();
    await secrets.set("itsaplan.token", fake.key);
    const tracker = new ItsaplanTracker({
      secrets,
      savedBaseUrl: () => settings.get().integrations.itsaplan.baseUrl,
      fetch: fake.fetch,
    });
    services = createServices({
      db: env.db.db,
      store: env.store,
      settings,
      paths,
      runner,
      secrets,
      imageEngines: new ImageEngineRegistry([]),
      userHome: env.dir,
      github: { fetch: env.gh.fetch, baseUrl: "https://api.github.test" },
      automations: { rescanMs: 0 },
      trackers: new TrackerRegistry([tracker]),
      itsaplan: { fetch: fake.fetch },
    });
    const claims = () => fake.requests.filter((r) => r === "POST /agent-runs/claim").length;
    const tick = async () => {
      services.itsaplanRunner.tick();
      for (let i = 0; i < 5; i++) await new Promise((resolve) => setImmediate(resolve));
    };

    fake.invocationUrl = "https://agent.example/run";
    await tick();
    expect(claims()).toBe(1);
    expect((await services.itsaplan.status()).runner).toMatchObject({ state: "endpoint_url" });
    await tick();
    expect(claims()).toBe(1);

    // The user removes the URL in itsaplan and saves the connection again.
    fake.invocationUrl = null;
    await services.itsaplan.save({
      baseUrl: FAKE_ITSAPLAN_URL,
      key: fake.key,
      agentUserId: fake.viewer.userId,
    });
    await tick();
    expect(claims()).toBe(2);
    expect((await services.itsaplan.status()).runner).toMatchObject({ state: "polling" });
  });
});
