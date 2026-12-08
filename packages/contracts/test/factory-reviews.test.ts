import { describe, expect, it } from "vitest";
import {
  DEFAULT_REVIEW_ROUNDS,
  EventEnvelope,
  FactoryItem,
  FactoryLoop,
  FactoryTuning,
  FactoryTuningPatch,
  FactoryWorkItem,
  reviewsEnabled,
  SetAutonomyModeRequest,
  withReviewRounds,
} from "../src";
import { ts } from "./fixtures";

/** Optional agent reviews (§10.1): the switch, review rounds apart from fix rounds, old settings. */

const loopWith = (tuning: unknown) => ({
  projectId: "p1",
  state: "idle",
  pausedReason: null,
  consecutiveFailures: 0,
  day: "2026-12-04",
  mergesToday: 0,
  lastDigestDay: null,
  enabledAt: ts,
  lastTickAt: null,
  updatedAt: ts,
  ...(tuning === undefined ? {} : { tuning }),
});

describe("the review settings", () => {
  it("reviews new projects, three times at most, with two fix rounds", () => {
    const t = FactoryTuning.parse({});
    expect(t).toMatchObject({ reviews: true, maxReviewRounds: 3, maxFixAttempts: 2 });
    expect(DEFAULT_REVIEW_ROUNDS).toBe(3);
    expect(reviewsEnabled(t)).toBe(true);
    expect(reviewsEnabled(FactoryLoop.parse(loopWith(undefined)).tuning)).toBe(true);
  });

  it("round-trips reviews turned off, by the switch or by 0 review rounds", () => {
    const off = FactoryTuning.parse({ reviews: false, maxReviewRounds: 2, maxFixAttempts: 4 });
    expect(FactoryTuning.parse(JSON.parse(JSON.stringify(off)))).toEqual(off);
    expect(off).toMatchObject({ reviews: false, maxReviewRounds: 2, maxFixAttempts: 4 });
    expect(reviewsEnabled(off)).toBe(false);
    const zero = FactoryTuning.parse({ maxReviewRounds: 0 });
    expect(FactoryTuning.parse(JSON.parse(JSON.stringify(zero)))).toEqual(zero);
    expect(zero).toMatchObject({ reviews: true, maxReviewRounds: 0, maxFixAttempts: 2 });
    expect(reviewsEnabled(zero)).toBe(false);
    expect(FactoryTuning.safeParse({ maxReviewRounds: -1 }).success).toBe(false);
    expect(FactoryTuning.safeParse({ reviews: "no" }).success).toBe(false);
  });

  it("reads settings saved before review rounds as reviewing exactly as before", () => {
    // One revise-round limit covered reviews too: the reviewer looked once, then once per round.
    for (const [fix, rounds] of [
      [0, 1],
      [1, 2],
      [2, 3],
      [5, 6],
    ] as const) {
      const old = FactoryTuning.parse({ maxFixAttempts: fix, requireCi: true });
      expect(old).toMatchObject({ reviews: true, maxReviewRounds: rounds, maxFixAttempts: fix });
      expect(reviewsEnabled(old)).toBe(true);
      // The same as a stored loop, and as a loop event replayed from the log.
      const loop = FactoryLoop.parse(loopWith({ maxFixAttempts: fix }));
      expect(loop.tuning).toMatchObject({ reviews: true, maxReviewRounds: rounds });
      const event = EventEnvelope.parse({
        seq: 1,
        sessionId: null,
        ts,
        type: "factory.loop.updated",
        payload: { loop: loopWith({ maxFixAttempts: fix }) },
      });
      expect(event.type === "factory.loop.updated" && event.payload.loop.tuning).toMatchObject({
        maxReviewRounds: rounds,
      });
    }
    // Review rounds someone saved stay as they are, 0 included.
    expect(FactoryTuning.parse({ maxFixAttempts: 0, maxReviewRounds: 0 }).maxReviewRounds).toBe(0);
    expect(withReviewRounds({ maxFixAttempts: 4, maxReviewRounds: 2 })).toEqual({
      maxFixAttempts: 4,
      maxReviewRounds: 2,
    });
    expect(withReviewRounds({})).toEqual({ maxReviewRounds: 3 });
    expect(withReviewRounds(null)).toBeNull();
  });

  it("changes only the knobs a patch sets", () => {
    expect(FactoryTuningPatch.parse({ reviews: false })).toEqual({ reviews: false });
    expect(FactoryTuningPatch.parse({ maxReviewRounds: 0 })).toEqual({ maxReviewRounds: 0 });
    expect(FactoryTuningPatch.parse({ maxFixAttempts: 1 })).toEqual({ maxFixAttempts: 1 });
    expect(
      SetAutonomyModeRequest.parse({ mode: "software_factory", tuning: { reviews: false } }).tuning,
    ).toEqual({ reviews: false });
    expect(FactoryTuningPatch.safeParse({ maxReviewRounds: -1 }).success).toBe(false);
  });
});

describe("an item's review decision", () => {
  const base = {
    id: "i1",
    projectId: "p1",
    workKey: "issue:3",
    title: "Add a counter",
    summary: "",
    source: "issue",
    area: null,
    acceptanceCriteria: [],
    score: null,
    stage: "verifying",
    issue: null,
    pr: null,
    builderSessionId: "s1",
    builderProvider: "claude",
    reviewerSessionId: null,
    reviewerProvider: null,
    reviewerNote: null,
    review: null,
    checks: [],
    attempts: 0,
    reason: null,
    note: null,
    mergeSha: null,
    revertOf: null,
    triageRequestedAt: null,
    createdAt: ts,
    updatedAt: ts,
    mergedAt: null,
    finishedAt: null,
  };

  it("round-trips an item that went on without a review, and reads old items as undecided", () => {
    const skipped = FactoryItem.parse({ ...base, agentReview: false });
    expect(skipped.agentReview).toBe(false);
    expect(FactoryItem.parse(JSON.parse(JSON.stringify(skipped)))).toEqual(skipped);
    expect(FactoryItem.parse({ ...base, agentReview: true }).agentReview).toBe(true);
    expect(FactoryItem.parse(base).agentReview).toBeNull();
    expect(FactoryItem.safeParse({ ...base, agentReview: "off" }).success).toBe(false);
  });

  it("shows it on the panel's work items", () => {
    const work = {
      id: "i1",
      title: "Add a counter",
      workKey: "issue:3",
      issue: null,
      pr: null,
      score: null,
      sessionId: null,
      stage: "verifying",
      source: "issue",
      reason: null,
      note: null,
      updatedAt: ts,
    };
    expect(FactoryWorkItem.parse(work).agentReview).toBeNull();
    const off = FactoryWorkItem.parse({ ...work, agentReview: false });
    expect(FactoryWorkItem.parse(JSON.parse(JSON.stringify(off)))).toEqual(off);
    expect(off.agentReview).toBe(false);
  });
});
