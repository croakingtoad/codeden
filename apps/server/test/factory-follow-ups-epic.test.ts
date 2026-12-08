import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  type FactoryItem,
  FactoryLimits,
  type Project,
  ScoutRound,
  type Session,
} from "@codeden/contracts";
import { ImageEngineRegistry } from "@codeden/providers";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ensureHome } from "../src/paths";
import { type AppServices, createServices } from "../src/services/container";
import { heldFollowUpId } from "../src/services/factory/follow-ups-held";
import { TrackerFactoryIssues } from "../src/services/factory/issues-port";
import { FOLLOW_UPS_HELD } from "../src/services/factory/store";
import type { RunnerPort } from "../src/services/runner-port";
import { MemorySecretStore } from "../src/services/secrets";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { SettingsStore } from "../src/settings-store";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanTracker } from "./fakes/itsaplan";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * CDEN-55 (FR-F9): review follow-ups and scout findings the factory files go under the epic of
 * the work they came from, in the current cycle (or the next when it ended), not loose at the top
 * of the tracker. Work with no epic, and GitHub projects (NFR-3), are filed as before.
 */

let env: GithubEnv;
let services: AppServices;
let project: Project;
let fake: FakeItsaplan;
let itsaplan: ItsaplanTracker;

afterEach(async () => {
  vi.useRealTimers();
  await env?.close();
});

async function setup(
  mode: "software_factory" | "dark_factory",
  tracker: "itsaplan" | "github" = "itsaplan",
): Promise<void> {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-12-01T08:00:00.000Z"));
  fake = new FakeItsaplan();
  env = createGithubEnv(tracker === "itsaplan" ? { tracker: itsaplanTracker(fake) } : {});
  const paths = ensureHome(join(env.dir, "home"));
  const secrets = new MemorySecretStore();
  void secrets.set("itsaplan.token", fake.key);
  itsaplan = new ItsaplanTracker({
    secrets,
    savedBaseUrl: () => FAKE_ITSAPLAN_URL,
    fetch: fake.fetch,
  });
  const runner: RunnerPort = {
    isConnected: () => true,
    runnerId: () => "r1",
    providers: () => [],
    mcpProxyUrl: () => null,
    waitForConnection: async () => true,
    request: (async () => ({})) as RunnerPort["request"],
  };
  services = createServices({
    db: env.db.db,
    store: env.store,
    settings: new SettingsStore(paths.settings),
    paths,
    runner,
    exec: async (command, args) =>
      command === "gh" && args[0] === "auth"
        ? { code: 0, stdout: "tok-1\n", stderr: "", notFound: false, timedOut: false, path: "gh" }
        : { code: null, stdout: "", stderr: "", notFound: true, timedOut: false, path: null },
    secrets: new MemorySecretStore(),
    imageEngines: new ImageEngineRegistry([]),
    userHome: env.dir,
    github: { fetch: env.gh.fetch, baseUrl: "https://api.github.test" },
    automations: { rescanMs: 0 },
    // A GitHub project gets the default registry, whose GitHub Issues tracker files on GitHub.
    ...(tracker === "itsaplan"
      ? {
          trackers: new TrackerRegistry([itsaplan]),
        }
      : {}),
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

const sync = () => services.github.trackerSync.syncProject(project.id);
const created = (title: string) => [...fake.issues.values()].find((i) => i.title === title);

/** An epic with one leaf under it in the fake tracker, and a loose leaf; synced. */
async function epicWithLeaf() {
  const epic = fake.addIssue({ title: "Data export", author: "ann" });
  const leaf = fake.addIssue({ title: "CSV export", author: "ann" });
  fake.touch(leaf.id, (i) => {
    i.parentId = epic.id;
  });
  const loose = fake.addIssue({ title: "Fix typo", author: "ann" });
  await sync();
  return { epic, leaf, loose };
}

/** Finish the fake's cycle `id` early at `at`; its end date stays as planned. */
function finishEarly(id: number, at: string): void {
  const cycle = fake.cycles.find((c) => c.id === id);
  if (!cycle) throw new Error(`no cycle ${id}`);
  cycle.completedAt = at;
}

/** A merged item for the tracker issue `number`, with one follow-up (held for the scout with `heldAt`). */
function mergedItem(number: number, followUp: string, heldAt?: string): FactoryItem {
  const issue = services.github.data.issue(project.id, number);
  if (!issue) throw new Error(`#${number} was not synced`);
  return services.factory.data.createItem({
    trust: "trusted",
    projectId: project.id,
    workKey: `issue:${issue.key}`,
    title: issue.title,
    summary: "Done",
    source: "issue",
    stage: "merged",
    issue: { number, key: issue.key, url: issue.url, title: issue.title, tracker: "itsaplan" },
    followUps: [{ title: followUp, severity: "low", issue: null, heldAt }],
    nudges: heldAt ? { [FOLLOW_UPS_HELD]: heldAt } : {},
  });
}

describe("factory follow-ups filed under the epic (CDEN-55)", () => {
  it("files a review follow-up as a child of its work's epic, in the current cycle", async () => {
    await setup("software_factory");
    const current = fake.addCycle("Cycle 1", "2026-11-20", "2026-12-15");
    fake.addCycle("Cycle 2", "2026-12-15", "2026-12-31");
    const { epic, leaf } = await epicWithLeaf();
    const item = mergedItem(leaf.sequenceNumber, "Debounce the export");

    await services.factory.fileFollowUp(project.id, item.id, 0);

    expect(created("Debounce the export")).toMatchObject({ parentId: epic.id, cycleId: current });
  });

  it("files into the next cycle when the current one has ended", async () => {
    await setup("software_factory");
    fake.addCycle("Cycle 1", "2026-11-01", "2026-11-30");
    const next = fake.addCycle("Cycle 2", "2026-12-05", "2026-12-20");
    const { epic, leaf } = await epicWithLeaf();
    const item = mergedItem(leaf.sequenceNumber, "Debounce the export");

    await services.factory.fileFollowUp(project.id, item.id, 0);

    expect(created("Debounce the export")).toMatchObject({ parentId: epic.id, cycleId: next });
  });

  it("files into the next cycle when the current one was finished early (CDEN-301)", async () => {
    await setup("software_factory");
    // Current by its dates, but finished early: itsaplan refuses new issues in it.
    const early = fake.addCycle("Cycle 1", "2026-11-20", "2026-12-15");
    finishEarly(early, "2026-11-30T17:00:00.000Z");
    const next = fake.addCycle("Cycle 2", "2026-12-15", "2026-12-31");
    const { epic, leaf } = await epicWithLeaf();
    const item = mergedItem(leaf.sequenceNumber, "Debounce the export");

    await services.factory.fileFollowUp(project.id, item.id, 0);

    expect(created("Debounce the export")).toMatchObject({ parentId: epic.id, cycleId: next });
  });

  it("files with no cycle when the one finished early has no next (CDEN-301)", async () => {
    await setup("software_factory");
    const early = fake.addCycle("Cycle 1", "2026-11-20", "2026-12-15");
    finishEarly(early, "2026-11-30T17:00:00.000Z");
    const { epic, leaf } = await epicWithLeaf();
    const item = mergedItem(leaf.sequenceNumber, "Debounce the export");

    await services.factory.fileFollowUp(project.id, item.id, 0);

    expect(created("Debounce the export")).toMatchObject({ parentId: epic.id, cycleId: null });
  });

  it.each([
    ["has no cycles", () => {}],
    [
      "has cycles turned off",
      () => {
        fake.addCycle("Cycle 1", "2026-11-20", "2026-12-15");
        fake.cyclesDenied = "Cycles are turned off for this project";
      },
    ],
  ])("files under the epic with no cycle when the tracker %s", async (_case, arrange) => {
    await setup("software_factory");
    arrange();
    const { epic, leaf } = await epicWithLeaf();
    const item = mergedItem(leaf.sequenceNumber, "Debounce the export");

    await services.factory.fileFollowUp(project.id, item.id, 0);

    expect(created("Debounce the export")).toMatchObject({ parentId: epic.id, cycleId: null });
  });

  it("relates the follow-up to its epic when a child would nest too deep", async () => {
    await setup("software_factory");
    // A chain of epics 8 deep (itsaplan's nesting depth) with the leaf at the bottom.
    let parent = fake.addIssue({ title: "Level 0", author: "ann" });
    for (let level = 1; level <= 8; level++) {
      const child = fake.addIssue({ title: `Level ${level}`, author: "ann" });
      fake.touch(child.id, (i) => {
        i.parentId = parent.id;
      });
      parent = child;
    }
    const leaf = fake.addIssue({ title: "CSV export", author: "ann" });
    fake.touch(leaf.id, (i) => {
      i.parentId = parent.id;
    });
    await sync();
    const item = mergedItem(leaf.sequenceNumber, "Debounce the export");

    await services.factory.fileFollowUp(project.id, item.id, 0);

    const filed = created("Debounce the export");
    expect(filed?.parentId).toBeNull();
    expect(fake.links).toContainEqual(
      expect.objectContaining({ from: filed?.id, to: parent.id, kind: "relates" }),
    );
  });

  it("logs a refused relates link and still files the issue (CDEN-300)", async () => {
    await setup("software_factory");
    // A chain of epics 8 deep (itsaplan's nesting depth), so a new issue can only relate to it.
    let parent = fake.addIssue({ title: "Level 0", author: "ann" });
    for (let level = 1; level <= 8; level++) {
      const child = fake.addIssue({ title: `Level ${level}`, author: "ann" });
      fake.touch(child.id, (i) => {
        i.parentId = parent.id;
      });
      parent = child;
    }
    await sync();
    const epic = services.github.data.issue(project.id, parent.sequenceNumber)?.key;
    if (!epic) throw new Error("the epic was not synced");
    vi.spyOn(itsaplan, "link").mockRejectedValue(new Error("Linking is turned off"));
    const log = vi.fn();
    const issues = new TrackerFactoryIssues({
      trackers: new TrackerRegistry([itsaplan]),
      projects: services.projects,
      github: services.github,
      log,
    });

    const filed = await issues.createIssue(project.id, {
      title: "Debounce the export",
      body: "Found in review.",
      labels: [],
      epic,
    });

    expect(created("Debounce the export")).toMatchObject({ parentId: null });
    expect(filed.key).toBeTruthy();
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]?.[0]).toContain(filed.key);
    expect(log.mock.calls[0]?.[0]).toContain(`epic ${epic}`);
    expect(log.mock.calls[0]?.[0]).toContain("Linking is turned off");
  });

  it("files a follow-up of work with no epic as before: no parent, no cycle", async () => {
    await setup("software_factory");
    fake.addCycle("Cycle 1", "2026-11-20", "2026-12-15");
    const { loose } = await epicWithLeaf();
    const item = mergedItem(loose.sequenceNumber, "Spell-check the docs");

    await services.factory.fileFollowUp(project.id, item.id, 0);

    expect(created("Spell-check the docs")).toMatchObject({ parentId: null, cycleId: null });
  });

  it("files a scout finding covering held follow-ups under their epic", async () => {
    await setup("dark_factory");
    const current = fake.addCycle("Cycle 1", "2026-11-20", "2026-12-15");
    const { epic, leaf } = await epicWithLeaf();
    const item = mergedItem(leaf.sequenceNumber, "Debounce the export", new Date().toISOString());
    const scout: Session = env.addSession({ projectId: project.id });
    const loop = services.factory.data.loopOrNew(project.id, new Date());
    const at = new Date().toISOString();
    services.factory.data.saveLoop({
      ...loop,
      scout: {
        ...loop.scout,
        sessionId: scout.id,
        round: ScoutRound.parse({ id: "r1", phase: "filing", startedAt: at, sentAt: at }),
      },
    });

    await services.factory.fileIssue(scout, {
      title: "Debounce the export",
      summary: "Save once per burst.",
      type: "bug",
      acceptanceCriteria: ["Saves once"],
      priority: "normal",
      findingIds: [heldFollowUpId(item.id, 0)],
    });

    expect(created("Debounce the export")).toMatchObject({ parentId: epic.id, cycleId: current });
  });

  it("files a GitHub project's follow-up exactly as before (NFR-3)", async () => {
    await setup("software_factory", "github");
    const gh = env.gh.addIssue({ title: "CSV export" });
    await sync();
    const tracker = services.trackers.forProject(project);
    if (!tracker) throw new Error("no tracker");
    const create = vi.spyOn(tracker, "createIssue");
    const issue = services.github.data.issue(project.id, gh.number);
    const item = services.factory.data.createItem({
      trust: "trusted",
      projectId: project.id,
      workKey: `issue:${gh.number}`,
      title: "CSV export",
      summary: "Done",
      source: "issue",
      stage: "merged",
      issue: {
        number: gh.number,
        key: issue?.key ?? `#${gh.number}`,
        url: "",
        title: "CSV export",
      },
      followUps: [{ title: "Debounce the export", severity: "low", issue: null }],
    });

    await services.factory.fileFollowUp(project.id, item.id, 0);

    expect(create).toHaveBeenCalledTimes(1);
    expect(Object.keys(create.mock.calls[0]?.[1] ?? {}).sort()).toEqual([
      "body",
      "labels",
      "title",
    ]);
  });
});
