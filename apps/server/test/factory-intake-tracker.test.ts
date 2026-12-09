import type { FactoryItem, GithubIssue } from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { classifyIssue } from "../src/services/factory/classify";
import { TrackerFactoryIssues } from "../src/services/factory/issues-port";
import type { GithubService } from "../src/services/github/github-service";
import { MemorySecretStore } from "../src/services/secrets";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../src/services/trackers/registry";
import {
  FAKE_ITSAPLAN_URL,
  FakeItsaplan,
  itsaplanProject,
  itsaplanTracker,
} from "./fakes/itsaplan";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";

/**
 * CDEN-48 (FR-F1): the factory takes work from an itsaplan project by a qualified trusted author
 * or by delegation to CodeDen's account, classifies it by issue type first, writes no labels the
 * project lacks when it is set to skip them, and shows the issue's key on its card.
 */

let env: FactoryEnv;
let limits: FactoryEnv["project"]["factoryLimits"];
afterEach(() => env?.close());

const fake = new FakeItsaplan();

function itsaplanEnv(trustedAuthors = ["itsaplan:ann"]) {
  env = createFactoryEnv();
  limits = { ...env.project.factoryLimits, trustedAuthors };
  env.updateProject({ tracker: itsaplanTracker(fake), factoryLimits: limits });
  let calls = 0;
  env.model = async () => {
    calls += 1;
    return null;
  };
  return { modelCalls: () => calls };
}

/** An itsaplan issue as the sync projects it. */
function trackerIssue(
  opts: { title: string; author: string },
  fields: Partial<GithubIssue> = {},
): GithubIssue {
  const issue = env.gh.openIssue({ projectId: env.project.id, ...opts });
  Object.assign(issue, {
    tracker: "itsaplan",
    key: `TT-${issue.number}`,
    url: `${FAKE_ITSAPLAN_URL}/team/TT/issues/${issue.number}`,
    ...fields,
  });
  return issue;
}

const enable = () => env.factory.setMode(env.project.id, { mode: "software_factory", limits });
const tick = () => env.factory.tick(env.project.id);
const byIssue = (number: number) =>
  env.factory.data.items(env.project.id).find((i) => i.issue?.number === number) as FactoryItem;

describe("factory intake on an itsaplan project (CDEN-48)", () => {
  it("takes in a qualified trusted author's issue, classifies it by type and shows its key", async () => {
    const { modelCalls } = itsaplanEnv();
    await enable();
    const issue = trackerIssue(
      { title: "Add CSV export", author: "ann" },
      { type: "bug", typeName: "Bug", labels: ["factory:feature"] },
    );
    await tick();
    await tick();
    const item = byIssue(issue.number);
    expect(item).toMatchObject({ trust: "trusted", type: "bug" });
    expect(item.classification).toMatchObject({ by: "type", confidence: "high" });
    expect(item.issue).toMatchObject({ number: issue.number, key: `TT-${issue.number}` });
    expect(modelCalls()).toBe(0);
  });

  it("ignores an untrusted author, and a GitHub login of the same name is not the tracker's", async () => {
    itsaplanEnv(["mallory"]);
    await enable();
    const issue = trackerIssue({ title: "Do this", author: "mallory" });
    await tick();
    expect(byIssue(issue.number)).toMatchObject({ stage: "ignored", trust: "untrusted" });
  });

  it("takes in an issue delegated to CodeDen's account, whoever wrote it and whenever", async () => {
    itsaplanEnv();
    const old = trackerIssue(
      { title: "Old outsider issue", author: "mallory" },
      { createdAt: "2020-01-01T00:00:00.000Z", delegate: "codeden" },
    );
    const elsewhere = trackerIssue(
      { title: "Someone else's", author: "mallory" },
      { createdAt: "2020-01-01T00:00:00.000Z", delegate: "orville" },
    );
    await enable();
    await tick();
    expect(byIssue(old.number)).toMatchObject({ trust: "admitted", admittedBy: "delegation" });
    expect(byIssue(old.number).stage).not.toBe("ignored");
    expect(byIssue(elsewhere.number)).toBeUndefined();
    // CDEN-278: it was delegated, not let in by hand.
    const said = env.gh.comments.map((c) => c.body).join("\n");
    expect(said).toContain("delegated to CodeDen by an author who isn't trusted");
    expect(said).not.toContain("let in by hand");
  });

  it("lets in an ignored issue once it is delegated to CodeDen", async () => {
    itsaplanEnv();
    await enable();
    const issue = trackerIssue({ title: "Outsider", author: "mallory" });
    await tick();
    expect(byIssue(issue.number).stage).toBe("ignored");
    issue.delegate = "CodeDen";
    await tick();
    expect(byIssue(issue.number)).toMatchObject({
      trust: "admitted",
      admittedBy: "delegation",
      reason: null,
    });
    const said = env.gh.comments.map((c) => c.body).join("\n");
    expect(said).toContain("delegated to CodeDen by an author who isn't trusted");
    expect(byIssue(issue.number).stage).not.toBe("ignored");
  });
});

describe("classification order (FR-F1)", () => {
  const now = new Date("2026-12-04T10:00:00.000Z");
  const never = async () => {
    throw new Error("the model is not asked");
  };

  it("uses the issue type first, then labels, then the model", async () => {
    const typed = await classifyIssue(
      {
        title: "Crash on save",
        body: "",
        labels: ["factory:feature"],
        type: "docs",
        typeName: "Doc",
      },
      never,
      now,
    );
    expect(typed).toMatchObject({
      type: "docs",
      by: "type",
      rationale: "The issue's type is Doc.",
    });
    // A task or chore names no pipeline: the label decides.
    const task = await classifyIssue(
      { title: "Tidy", body: "", labels: ["factory:feature"], type: "task" },
      never,
      now,
    );
    expect(task).toMatchObject({ type: "feature", by: "label" });
    const modelled = await classifyIssue(
      { title: "Tidy", body: "", labels: [], type: "chore" },
      async () => '{"type":"bug","confidence":"medium","rationale":"Broken."}',
      now,
    );
    expect(modelled).toMatchObject({ type: "bug", by: "model" });
  });
});

describe("factory labels on an itsaplan project (FR-F1, missingLabels)", () => {
  function setup(missingLabels: "create" | "skip") {
    const plan = new FakeItsaplan();
    const secrets = new MemorySecretStore();
    void secrets.set("itsaplan.token", plan.key);
    const tracker = new ItsaplanTracker({
      secrets,
      savedBaseUrl: () => FAKE_ITSAPLAN_URL,
      fetch: plan.fetch,
    });
    const project = { ...itsaplanProject(plan), tracker: itsaplanTracker(plan, missingLabels) };
    const raw = plan.addIssue({ title: "Fix export" });
    const key = `${plan.projectKey}-${raw.sequenceNumber}`;
    const issues = new TrackerFactoryIssues({
      trackers: new TrackerRegistry([tracker]),
      projects: { get: () => project },
      github: { data: { issue: () => ({ key }) } } as unknown as GithubService,
    });
    const labelNames = () =>
      raw.labelIds.map((id) => plan.project.labels.find((l) => l.id === id)?.name);
    return { plan, project, raw, issues, labelNames };
  }

  it("creates no labels the project lacks when it is set to skip them", async () => {
    const { plan, project, raw, issues, labelNames } = setup("skip");
    await issues.labelIssue(project.id, raw.sequenceNumber, ["codeden-factory", "factory:bug"]);
    expect(plan.requests.filter((r) => r.startsWith("POST") && r.includes("/labels"))).toEqual([]);
    expect(labelNames()).toEqual([]);
  });

  it("creates them when it is set to create them", async () => {
    const { project, raw, issues, labelNames } = setup("create");
    await issues.labelIssue(project.id, raw.sequenceNumber, ["codeden-factory", "factory:bug"]);
    expect(labelNames()).toEqual(["codeden-factory", "factory:bug"]);
  });
});
