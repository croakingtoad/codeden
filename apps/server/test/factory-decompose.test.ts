import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { FactoryLimits, type Project } from "@codeden/contracts";
import { ImageEngineRegistry } from "@codeden/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureHome } from "../src/paths";
import { type AppServices, createServices } from "../src/services/container";
import { decomposeNoticeId } from "../src/services/factory/decompose";
import { FACTORY_LABEL } from "../src/services/factory/intake";
import type { RunnerPort } from "../src/services/runner-port";
import { MemorySecretStore } from "../src/services/secrets";
import { breakdownInboxId } from "../src/services/trackers/breakdown-approval";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { SettingsStore } from "../src/settings-store";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanTracker } from "./fakes/itsaplan";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * CDEN-50 (FR-F4, FR-L8): an epic the factory would take in goes to the Decompose step, which
 * hands it to the PM's `plan_epic`. Outside a dark factory the breakdown waits in the inbox and
 * nothing is created; a dark factory approves it and records a factory decision; the children,
 * once in the tracker, are taken in by intake like any other leaf.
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
  { title: "Export schema", body: "Add the table.", checklist: [], type: "task" },
  { title: "Export API", body: "Serve it.", checklist: [], type: "feature", blockedBy: [0] },
];

let env: GithubEnv;
let services: AppServices;
let project: Project;
let fake: FakeItsaplan;

afterEach(async () => {
  vi.useRealTimers();
  await env?.close();
});

async function setup(mode: "software_factory" | "dark_factory"): Promise<void> {
  // The fake tracker's clock starts 2026-12-01 09:00: the factory is switched on before that, so
  // the children it creates later count as opened after it (`takenIn`).
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-01T08:00:00.000Z"));
  fake = new FakeItsaplan();
  env = createGithubEnv({ tracker: itsaplanTracker(fake) });
  const paths = ensureHome(join(env.dir, "home"));
  const secrets = new MemorySecretStore();
  void secrets.set("itsaplan.token", fake.key);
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
    trackers: new TrackerRegistry([
      new ItsaplanTracker({ secrets, savedBaseUrl: () => FAKE_ITSAPLAN_URL, fetch: fake.fetch }),
    ]),
  });
  project = env.githubProject;
  mkdirSync(join(project.path, ".codeden"), { recursive: true });
  writeFileSync(join(project.path, ".codeden", "VISION.md"), "# Vision\n\nExport data.\n");
  await services.factory.setMode(project.id, {
    mode,
    limits: FactoryLimits.parse({ trustedAuthors: ["itsaplan:ann"], dailyBudget: { usd: 10 } }),
  });
  project = services.projects.get(project.id);
}

/** An epic by a trusted author with one subtask, synced into CodeDen. */
async function epicInTracker() {
  const epic = fake.addIssue({ title: "CSV export", author: "ann", labels: [FACTORY_LABEL] });
  const child = fake.addIssue({ title: "Export button", author: "ann" });
  fake.touch(child.id, (i) => {
    i.parentId = epic.id;
  });
  await sync();
  return { epic, child };
}

const sync = () => services.github.trackerSync.syncProject(project.id);
const tick = () => services.factory.tick(project.id);
const itemFor = (number: number) =>
  services.factory.data.items(project.id).find((i) => i.issue?.number === number);
const decomposeNotices = () =>
  services.orchestration.notices
    .list({ projectId: project.id, target: "pm" })
    .filter((n) => n.id.startsWith("factory.decompose:"));
const factoryDecisions = () =>
  services.inbox
    .list({ projectId: project.id })
    .filter((i) => i.title.startsWith("Factory decided: Approve the breakdown of"));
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

describe("the Decompose step for epics (CDEN-50)", () => {
  it("hands an epic to the PM once, and in a software factory its breakdown waits in the inbox", async () => {
    await setup("software_factory");
    const { epic, child } = await epicInTracker();
    await tick();
    await tick();

    expect(decomposeNotices().map((n) => n.id)).toEqual([
      decomposeNoticeId(project.id, { number: epic.sequenceNumber }),
    ]);
    expect(decomposeNotices()[0]?.data).toMatchObject({ event: "triage_needed" });
    // The epic itself is never built; its existing subtask is a leaf like any other.
    expect(itemFor(epic.sequenceNumber)).toBeUndefined();
    expect(itemFor(child.sequenceNumber)).toBeDefined();

    const out = await planEpic(epic.sequenceNumber);
    expect(out.created).toBeUndefined();
    const key = `${fake.projectKey}-${epic.sequenceNumber}`;
    expect(services.inbox.find(breakdownInboxId(project.id, key))?.status).toBe("open");
    // Nothing was written to the tracker: the epic still has its one subtask.
    expect([...fake.issues.values()].filter((i) => i.parentId === epic.id)).toHaveLength(1);
    expect(factoryDecisions()).toHaveLength(0);
  });

  it("in a dark factory approves the breakdown, records the decision, and intake takes the children in", async () => {
    await setup("dark_factory");
    const { epic } = await epicInTracker();
    await tick();
    expect(decomposeNotices()).toHaveLength(1);

    const out = await planEpic(epic.sequenceNumber);
    expect(out.created).toHaveLength(2);
    const key = `${fake.projectKey}-${epic.sequenceNumber}`;
    const decided = factoryDecisions();
    expect(decided).toHaveLength(1);
    expect(decided[0]?.body).toContain(`under ${key}`);

    await sync();
    await tick();
    const children = [...fake.issues.values()].filter(
      (i) => i.parentId === epic.id && CHILDREN.some((c) => c.title === i.title),
    );
    expect(children).toHaveLength(2);
    for (const c of children) {
      expect(itemFor(c.sequenceNumber)).toMatchObject({ source: "issue", trust: "trusted" });
    }
    expect(itemFor(epic.sequenceNumber)).toBeUndefined();
  });
});
