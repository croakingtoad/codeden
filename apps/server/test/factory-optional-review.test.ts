import { type FactoryLoop, REVIEW_OFF_DETAIL, type ReviewVerdictInit } from "@codeden/contracts";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { factoryLoops } from "../src/db/schema-factory";
import { upgradeLoop } from "../src/services/factory/store";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { factorySteps } from "./support/factory-steps";

/**
 * Optional agent reviews (§10.1, Review and revise): with reviews off, or 0 review rounds, a
 * built pull request goes straight to the merge checks. CI and the automatic checks still apply,
 * fix rounds still run, untrusted work still waits for a person, work already in review finishes
 * it, and settings saved before review rounds existed review exactly as before.
 */

let env: FactoryEnv;
afterEach(() => env?.close());
const { item, tick, enable, backlogItem, openPr, verifying, review, lastMessageTo } = factorySteps(
  () => env,
);

const REQUEST_CHANGES: ReviewVerdictInit = {
  verdict: "request_changes",
  summary: "The counter never resets",
  criteria: [{ criterion: "Counter increments", met: false }],
  vision: { aligned: true },
  tests: { adequate: true },
  security: { concerns: [] },
};

const reviewerStarts = () =>
  env.starts.filter((s) => s.workKey?.startsWith("factory:review:")).length;
const check = (id: string, name: string) => item(id).checks.find((c) => c.name === name);

describe("with reviews off", () => {
  it.each([
    ["the switch off", { reviews: false }],
    ["0 review rounds", { maxReviewRounds: 0 }],
  ])("merges on green checks without a review session (%s)", async (_how, tuning) => {
    env = createFactoryEnv();
    await enable("software_factory", { autoMerge: true, tuning });
    const { id } = backlogItem();
    await tick();
    await openPr(id, "success");
    // Straight from the builder's PR through the checks to the merge, in one pass.
    await tick();
    expect(reviewerStarts()).toBe(0);
    expect(item(id)).toMatchObject({ agentReview: false, reviewerSessionId: null });
    expect(check(id, "review")).toMatchObject({ state: "skipped" });
    expect(check(id, "review")?.detail).toContain(REVIEW_OFF_DETAIL);
    // The automatic checks still ran, and passed.
    expect(check(id, "ci")?.state).toBe("pass");
    expect(check(id, "tests")?.state).toBe("pass");
    expect(env.gh.merges).toHaveLength(1);
    expect((await env.factory.status(env.project.id)).inProgress[0]?.agentReview).toBe(false);
  });

  it("still sends failed CI back to the builder for a fix round", async () => {
    env = createFactoryEnv();
    await enable("software_factory", { tuning: { maxReviewRounds: 0, maxFixAttempts: 1 } });
    const { id } = backlogItem();
    await tick();
    const { pr, builder } = await openPr(id, "failure");
    await tick();
    expect(item(id)).toMatchObject({ stage: "building", attempts: 1 });
    expect(lastMessageTo(builder)).toMatch(/checks for your pull request/);
    pr.checks = "success";
    pr.failedChecks = [];
    await env.setStatus(builder, "idle");
    await tick();
    await tick();
    expect(reviewerStarts()).toBe(0);
    expect(env.gh.merges).toHaveLength(1);
  });

  it("fails code without test changes, since no reviewer can say none are needed", async () => {
    env = createFactoryEnv();
    await enable("software_factory", { tuning: { reviews: false, maxFixAttempts: 0 } });
    const created = backlogItem();
    await tick();
    const builder = item(created.id).builderSessionId as string;
    env.gh.openPr({ sessionId: builder, title: "Counter", files: ["src/counter.ts"] });
    await env.setStatus(builder, "idle");
    await tick();
    await tick();
    expect(check(created.id, "tests")).toMatchObject({ state: "fail" });
    expect(item(created.id).stage).toBe("failed");
    expect(env.gh.merges).toEqual([]);
  });

  it("never merges work let in from an untrusted author by itself", async () => {
    env = createFactoryEnv();
    await enable("software_factory", { autoMerge: true, tuning: { reviews: false } });
    const created = backlogItem();
    env.factory.data.updateItem(created.id, (i) => ({
      ...i,
      trust: "admitted",
      author: "stranger",
      admittedBy: "user",
    }));
    await tick();
    const builder = item(created.id).builderSessionId as string;
    env.gh.openPr({
      sessionId: builder,
      title: "Counter",
      files: ["src/counter.ts", "test/counter.test.ts"],
    });
    await env.setStatus(builder, "idle");
    await tick();
    await tick();
    expect(reviewerStarts()).toBe(0);
    expect(check(created.id, "review")?.state).toBe("skipped");
    expect(item(created.id).nudges.ready).toBeTruthy();
    expect(env.gh.merges).toEqual([]);
  });
});

describe("turning reviews off and on", () => {
  it("lets work already in review finish its review", async () => {
    env = createFactoryEnv();
    await enable("software_factory", { autoMerge: true });
    const { id } = await verifying("success");
    expect(item(id).agentReview).toBe(true);
    expect(reviewerStarts()).toBe(1);
    await enable("software_factory", { autoMerge: true, tuning: { reviews: false } });
    await tick();
    expect(check(id, "review")?.state).toBe("pending");
    expect(env.gh.merges).toEqual([]);
    review(id);
    await tick();
    expect(env.gh.merges).toHaveLength(1);
  });

  it("applies only to work that hasn't reached review yet when turned back on", async () => {
    env = createFactoryEnv();
    await enable("software_factory", { autoMerge: true, tuning: { reviews: false } });
    const { id, pr } = await verifying("pending");
    expect(item(id).agentReview).toBe(false);
    await enable("software_factory", { autoMerge: true, tuning: { reviews: true } });
    pr.checks = "success";
    await tick();
    expect(reviewerStarts()).toBe(0);
    expect(env.gh.merges).toHaveLength(1);
    // The next item reaches review with reviews on: it is reviewed.
    const next = await verifying("success", "Add a reset", 4);
    expect(item(next.id).agentReview).toBe(true);
    expect(reviewerStarts()).toBe(1);
  });
});

describe("settings saved before review rounds existed", () => {
  const stored = (tuning: Record<string, unknown>) =>
    upgradeLoop({ ...env.factory.data.loopOrNew(env.project.id), tuning } as FactoryLoop).tuning;

  it("keep reviews on, with the same revise rounds", async () => {
    env = createFactoryEnv();
    expect(stored({ maxFixAttempts: 0 })).toMatchObject({ reviews: true, maxReviewRounds: 1 });
    expect(stored({ maxFixAttempts: 1 })).toMatchObject({ reviews: true, maxReviewRounds: 2 });
    expect(stored({})).toMatchObject({ reviews: true, maxReviewRounds: 3, maxFixAttempts: 2 });

    // A loop row written before: one revise-round limit of 1, no review settings.
    await enable("software_factory", { autoMerge: true });
    const row = env.db.db
      .select()
      .from(factoryLoops)
      .where(eq(factoryLoops.projectId, env.project.id))
      .get();
    const { reviews: _r, maxReviewRounds: _m, ...old } = row?.loop.tuning ?? {};
    // The stored JSON has the old shape, which today's type doesn't describe.
    const tuning = { ...old, maxFixAttempts: 1 } as FactoryLoop["tuning"];
    env.db.db
      .update(factoryLoops)
      .set({ loop: { ...(row?.loop as FactoryLoop), tuning } })
      .where(eq(factoryLoops.projectId, env.project.id))
      .run();
    const { id, builder } = await verifying("success");
    expect(reviewerStarts()).toBe(1);
    // As before: one revise round after a request for changes, then the item fails.
    review(id, REQUEST_CHANGES);
    await tick();
    expect(item(id)).toMatchObject({ stage: "building", attempts: 1 });
    await env.setStatus(builder, "idle");
    await tick();
    review(id, REQUEST_CHANGES);
    await tick();
    expect(item(id).stage).toBe("failed");
    expect(env.gh.merges).toEqual([]);
  });
});
