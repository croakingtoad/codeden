import { afterEach, describe, expect, it } from "vitest";
import type { FactoryContext } from "../src/services/factory/context";
import { TrackerFactoryIssues } from "../src/services/factory/issues-port";
import { autoMerge } from "../src/services/factory/merge";
import { closeEarlyPrs, holdEarlyPr } from "../src/services/factory/spec-early-pr";
import type { GithubService } from "../src/services/github/github-service";
import { MemorySecretStore } from "../src/services/secrets";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanTracker } from "./fakes/itsaplan";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";

/**
 * CDEN-295: a factory comment names the other side so it reaches it. `#N` means the code host's
 * own issue or PR N there, so on an itsaplan project the PR names the issue by its key and link,
 * and the issue names the PR by its link. GitHub Issues projects keep the same texts (NFR-3).
 */

let env: FactoryEnv;
let plan: FakeItsaplan;
afterEach(() => env?.close());

/** A project with an open PR and an item for an issue; on itsaplan, issues go through its tracker. */
function setup(tracker: "itsaplan" | "github") {
  env = createFactoryEnv();
  const pr = env.gh.openPr({ sessionId: null, title: "Add a counter", files: ["src/a.ts"] });
  plan = new FakeItsaplan();
  const filed = plan.addIssue({ title: "Add a counter" });
  const key = `${plan.projectKey}-${filed.sequenceNumber}`;
  const number = tracker === "itsaplan" ? filed.sequenceNumber : 3;
  const url =
    tracker === "itsaplan"
      ? `${FAKE_ITSAPLAN_URL}/issues/${key}`
      : `https://github.com/acme/app/issues/${number}`;
  if (tracker === "itsaplan") {
    env.updateProject({ tracker: itsaplanTracker(plan) });
    const secrets = new MemorySecretStore();
    void secrets.set("itsaplan.token", plan.key);
    const onTracker = new TrackerFactoryIssues({
      trackers: new TrackerRegistry([
        new ItsaplanTracker({ secrets, savedBaseUrl: () => FAKE_ITSAPLAN_URL, fetch: plan.fetch }),
      ]),
      projects: { get: (id) => env.factory.ctx.projects.get(id) },
      github: {
        data: { issue: (_p: string, n: number) => (n === number ? { key } : null) },
      } as unknown as GithubService,
    });
    const through = new Set<PropertyKey>(["comment", "issueOnCodeHost"]);
    env.factory.ctx.issues = new Proxy(env.gh, {
      get: (target, prop) =>
        through.has(prop)
          ? Reflect.get(onTracker, prop, onTracker).bind(onTracker)
          : Reflect.get(target, prop, target),
    }) as FactoryContext["issues"];
  }
  const created = env.factory.data.createItem({
    trust: "trusted",
    projectId: env.project.id,
    workKey: `issue:${number}`,
    title: "Add a counter",
    summary: "Users want to count things",
    source: "issue",
    stage: "verifying",
    type: "feature",
    investigation: null,
    score: null,
    acceptanceCriteria: ["Counter increments"],
    issue: {
      number,
      url,
      title: "Add a counter",
      ...(tracker === "itsaplan" ? { key, tracker } : {}),
    },
  });
  const item = env.factory.data.updateItem(created.id, (i) => ({ ...i, pr: pr.ref }));
  const ctx = env.factory.ctx;
  const project = ctx.projects.get(env.project.id);
  return { ctx, project, item, pr, filed, key, url, number };
}

type Setup = ReturnType<typeof setup>;
const prComments = (s: Setup) =>
  env.gh.comments.filter((c) => c.number === s.pr.ref.number).map((c) => c.body);
const itsaplanComments = (s: Setup) =>
  plan.entries.filter((e) => e.issueId === s.filed.id && e.kind === "comment").map((e) => e.body);

async function merge(s: Setup) {
  const loop = s.ctx.store.loopOrNew(s.project.id, s.ctx.now());
  const checks = [
    {
      name: "tests" as const,
      state: "pass" as const,
      detail: null,
      escalate: false,
      at: s.ctx.now().toISOString(),
    },
  ];
  const done = await autoMerge(s.ctx, s.project, loop, s.item, s.pr, checks, { path: "current" });
  expect("failed" in done).toBe(false);
}

/** The item stopped without an approved spec while its early PR waited: the PR gets closed. */
async function closeEarly(s: Setup) {
  const key = `early_pr_${s.pr.ref.number}`;
  s.ctx.store.updateItem(s.item.id, (i) => ({
    ...i,
    stage: "rejected",
    pr: null,
    nudges: { ...i.nudges, [key]: s.ctx.now().toISOString() },
  }));
  await closeEarlyPrs(s.ctx, s.project);
  return env.gh.closed.filter((c) => c.number === s.pr.ref.number).map((c) => c.comment);
}

const MERGED = "Merged automatically by the CodeDen factory in";

describe("factory comments name the other side so it reaches it (CDEN-295)", () => {
  it("early PR on itsaplan: the PR names the issue by its key, linked", async () => {
    const s = setup("itsaplan");
    await holdEarlyPr(s.ctx, s.item, s.pr.ref);
    const [body] = prComments(s);
    expect(body).toContain(`Waiting for spec approval on [${s.key}](${s.url});`);
    expect(body).not.toMatch(/#\d/);
  });

  it("early PR on GitHub Issues: the same text as before (NFR-3)", async () => {
    const s = setup("github");
    await holdEarlyPr(s.ctx, s.item, s.pr.ref);
    expect(prComments(s)).toEqual([
      `**CodeDen software factory**: Waiting for spec approval on #${s.number}; this PR won't be reviewed or merged until then.`,
    ]);
  });

  it("merge on itsaplan: the issue names the PR by its link", async () => {
    const s = setup("itsaplan");
    await merge(s);
    const [body] = itsaplanComments(s);
    expect(body).toContain(`${MERGED} [PR #${s.pr.ref.number}](${s.pr.ref.url}) after`);
    expect(body).not.toMatch(/in #\d/);
  });

  it("merge on GitHub Issues: the same text as before (NFR-3)", async () => {
    const s = setup("github");
    await merge(s);
    expect(env.gh.comments.filter((c) => c.number === s.number).map((c) => c.body)).toEqual([
      `${MERGED} #${s.pr.ref.number} after every merge check passed (tests).`,
    ]);
  });

  it("early PR closed on itsaplan: the PR names the issue by its key, linked (CDEN-304)", async () => {
    const s = setup("itsaplan");
    const [body] = await closeEarly(s);
    expect(body).toContain(`It was opened before the spec on [${s.key}](${s.url}) was approved`);
    expect(body).not.toMatch(/#\d/);
  });

  it("early PR closed on GitHub Issues: the same text as before (NFR-3, CDEN-304)", async () => {
    const s = setup("github");
    expect(await closeEarly(s)).toEqual([
      `**CodeDen software factory**: closing this pull request. It was opened before the spec on #${s.number} was approved, and that work stopped.`,
    ]);
  });
});
