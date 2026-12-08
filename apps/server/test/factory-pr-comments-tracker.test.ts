import type { FactoryItem, MergeCheck } from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import type { FactoryContext } from "../src/services/factory/context";
import { handleFailure } from "../src/services/factory/failures";
import { TrackerFactoryIssues } from "../src/services/factory/issues-port";
import { readyForYou } from "../src/services/factory/merge";
import { rebuild } from "../src/services/factory/rebuild";
import { revertBlocked } from "../src/services/factory/revert-blocked";
import { holdEarlyPr } from "../src/services/factory/spec-early-pr";
import type { GithubService } from "../src/services/github/github-service";
import { MemorySecretStore } from "../src/services/secrets";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanTracker } from "./fakes/itsaplan";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import type { FakePr } from "./support/fake-factory-github";

/**
 * CDEN-292 (NFR-3): a factory comment meant for a pull request goes to the PR on the code host.
 * On an itsaplan project it never lands on the itsaplan issue whose number is the PR's; on
 * GitHub Issues the PR gets the same comment as before.
 */

let env: FactoryEnv;
let plan: FakeItsaplan;
/** The itsaplan issue the projection knows by the PR's number: the comment must not land here. */
let trap: { id: number; sequenceNumber: number };
afterEach(() => env?.close());

/**
 * A factory project with an open PR and its item. On itsaplan the factory's issue comments go
 * through the itsaplan tracker (the fake itsaplan), and the projection knows the PR's number as
 * an itsaplan issue; the rest of the issues port stays the scripted one.
 */
function setup(tracker: "itsaplan" | "github") {
  env = createFactoryEnv();
  const pr = env.gh.openPr({ sessionId: null, title: "Add a counter", files: ["src/a.ts"] });
  plan = new FakeItsaplan();
  trap = plan.addIssue({ title: "Unrelated" });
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
        data: {
          issue: (_p: string, n: number) =>
            n === pr.ref.number ? { key: `${plan.projectKey}-${trap.sequenceNumber}` } : null,
        },
      } as unknown as GithubService,
    });
    const gh = env.gh;
    env.factory.ctx.issues = new Proxy(gh, {
      get: (target, prop) =>
        prop === "comment" ? onTracker.comment.bind(onTracker) : Reflect.get(target, prop, target),
    }) as FactoryContext["issues"];
  }
  const created = env.factory.data.createItem({
    trust: "trusted",
    projectId: env.project.id,
    workKey: "issue:3",
    title: "Add a counter",
    summary: "Users want to count things",
    source: "issue",
    stage: "verifying",
    type: "feature",
    investigation: null,
    score: null,
    acceptanceCriteria: ["Counter increments"],
    issue: null,
  });
  const item = env.factory.data.updateItem(created.id, (i) => ({ ...i, pr: pr.ref }));
  const ctx = env.factory.ctx;
  const project = ctx.projects.get(env.project.id);
  return { ctx, project, loop: ctx.store.loopOrNew(project.id, ctx.now()), item, pr };
}

const failing = (item: FactoryItem, name: MergeCheck["name"], detail: string): FactoryItem =>
  env.factory.data.updateItem(item.id, (i) => ({
    ...i,
    checks: [{ name, state: "fail", detail, escalate: false, at: new Date().toISOString() }],
  }));

type Setup = ReturnType<typeof setup>;
const PATHS: Array<{ name: string; text: string; run: (s: Setup) => Promise<unknown> }> = [
  {
    name: "checks failed (left for a human)",
    text: "checks failed, so this PR is left for a human",
    run: (s) => handleFailure(s.ctx, s.project, s.loop, failing(s.item, "tests", "red")),
  },
  {
    name: "too large",
    text: "larger than the CodeDen factory's size limit (900 lines)",
    run: (s) => handleFailure(s.ctx, s.project, s.loop, failing(s.item, "size", "900 lines")),
  },
  {
    name: "ready for a maintainer",
    text: "Ready for a maintainer to review and merge.",
    run: (s) => readyForYou(s.ctx, s.project, s.item),
  },
  {
    name: "revert blocked",
    text: "the CodeDen factory can't merge this revert: CI failed",
    run: (s) => revertBlocked(s.ctx, s.project, s.loop, s.item, "CI failed"),
  },
  {
    name: "rebuild",
    text: "This pull request has merge conflicts, so the CodeDen factory is redoing the work",
    run: (s) => rebuild(s.ctx, s.project, s.loop, s.item, "has merge conflicts"),
  },
  {
    name: "early PR while the spec is held",
    text: "Waiting for spec approval on",
    run: (s) => holdEarlyPr(s.ctx, s.item, s.pr.ref),
  },
];

const onPr = (pr: FakePr, text: string) =>
  env.gh.comments.filter((c) => c.number === pr.ref.number && c.body.includes(text));

describe("factory comments meant for a pull request (CDEN-292)", () => {
  for (const path of PATHS) {
    it(`${path.name}: on itsaplan, the PR gets it and the issue with its number doesn't`, async () => {
      const s = setup("itsaplan");
      await path.run(s);
      expect(onPr(s.pr, path.text)).toHaveLength(1);
      expect(plan.requests.filter((r) => /^POST .*\/comments/.test(r))).toEqual([]);
    });

    it(`${path.name}: on GitHub Issues, the PR gets the same comment (NFR-3)`, async () => {
      const s = setup("github");
      await path.run(s);
      expect(onPr(s.pr, path.text)).toHaveLength(1);
    });
  }

  it("the itsaplan port would have put a PR-numbered comment on the unrelated issue", async () => {
    // Guards the test itself: without the fix, `ctx.issues.comment` on the PR's number lands here.
    const s = setup("itsaplan");
    await s.ctx.issues.comment(s.project.id, s.pr.ref.number, "misrouted");
    expect(plan.requests.filter((r) => r === `POST /issues/${trap.id}/comments`)).toHaveLength(1);
    expect(onPr(s.pr, "misrouted")).toEqual([]);
  });
});
