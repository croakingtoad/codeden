import { describe, expect, it } from "vitest";
import {
  FactoryDigest,
  type FactoryGroupStats,
  FactoryScorecard,
  FactoryScorecardQuery,
  type FactoryScorecardRow,
  FactoryWorkItem,
  GithubIssuesQuery,
  SCORECARD_WINDOWS,
  TrackerCapabilities,
} from "../src";
import { ts } from "./fixtures";

const row: FactoryScorecardRow = {
  key: "codex:gpt-5.5|claude:-",
  builder: { provider: "codex", model: "gpt-5.5" },
  reviewer: { provider: "claude", model: null },
  finished: 5,
  merged: 4,
  failed: 1,
  firstPass: 3,
  reviseRounds: 2,
  reverted: 1,
  medianMergeMs: 5_400_000,
  costUsd: 21.5,
  costPerMergeUsd: 5.375,
  estimatedUsd: 1.25,
  unpricedTurns: 0,
  apiEquivalent: true,
  spotChecked: 2,
  spotProblems: 1,
};

describe("factory scorecard (#361)", () => {
  it("reads the window from the query string, 30 days by default", () => {
    expect(FactoryScorecardQuery.parse({})).toEqual({ days: 30 });
    for (const days of SCORECARD_WINDOWS) {
      expect(FactoryScorecardQuery.parse({ days: String(days) })).toEqual({ days });
    }
    for (const days of ["0", "14", "365", "abc", "30.5", ""]) {
      expect(FactoryScorecardQuery.safeParse({ days }).success).toBe(false);
    }
  });

  it("round-trips a scorecard", () => {
    const card: FactoryScorecard = {
      projectId: "p1",
      days: 30,
      since: ts,
      finished: 5,
      builders: [{ ...row, key: "codex:gpt-5.5", reviewer: null }],
      reviewers: [{ ...row, key: "claude:-", builder: null }],
      pairs: [row, { ...row, key: "codex:gpt-5.5|none", reviewer: null, merged: 0, firstPass: 0 }],
    };
    expect(FactoryScorecard.parse(JSON.parse(JSON.stringify(card)))).toEqual(card);
  });

  it("reads rows from before spot-checks as none checked (#380)", () => {
    const { spotChecked: _c, spotProblems: _p, ...old } = row;
    const card = { projectId: "p1", days: 30, since: ts, finished: 5, builders: [old] };
    const parsed = FactoryScorecard.parse({ ...card, reviewers: [], pairs: [] });
    expect(parsed.builders[0]).toMatchObject({ spotChecked: 0, spotProblems: 0 });
    expect(
      FactoryScorecard.safeParse({
        ...card,
        builders: [{ ...row, spotProblems: -1 }],
        reviewers: [],
        pairs: [],
      }).success,
    ).toBe(false);
  });

  it("rejects figures that can't be", () => {
    const card = { projectId: "p1", days: 7, since: ts, finished: 1, builders: [], pairs: [] };
    expect(FactoryScorecard.safeParse({ ...card, reviewers: [] }).success).toBe(true);
    expect(FactoryScorecard.safeParse({ ...card, days: 14, reviewers: [] }).success).toBe(false);
    expect(
      FactoryScorecard.safeParse({ ...card, reviewers: [{ ...row, merged: -1 }] }).success,
    ).toBe(false);
    expect(
      FactoryScorecard.safeParse({
        ...card,
        reviewers: [{ ...row, builder: { provider: "codex", model: "" } }],
      }).success,
    ).toBe(false);
  });
});

describe("per-epic and per-cycle figures (CDEN-54, FR-F8)", () => {
  const epic: FactoryGroupStats = {
    group: { id: "CDEN-6", name: "Factory on trackers" },
    done: 2,
    total: 5,
    prsMerged: 3,
    spendUsd: 1.25,
    blocked: 1,
  };
  const none: FactoryGroupStats = { ...epic, group: null, done: 0, total: 1, prsMerged: 0 };
  const card = {
    projectId: "p1",
    days: 30 as const,
    since: ts,
    finished: 0,
    builders: [],
    reviewers: [],
  };

  it("takes an optional grouping, epic or cycle", () => {
    expect(FactoryScorecardQuery.parse({ groupBy: "epic" })).toEqual({ days: 30, groupBy: "epic" });
    expect(FactoryScorecardQuery.parse({ days: "7", groupBy: "cycle" })).toEqual({
      days: 7,
      groupBy: "cycle",
    });
    expect(FactoryScorecardQuery.safeParse({ groupBy: "label" }).success).toBe(false);
  });

  it("round-trips the groups, and a scorecard without them stays as it was", () => {
    const grouped: FactoryScorecard = {
      ...card,
      pairs: [],
      groupBy: "epic",
      groups: [epic, none],
    };
    expect(FactoryScorecard.parse(JSON.parse(JSON.stringify(grouped)))).toEqual(grouped);
    const plain = FactoryScorecard.parse({ ...card, pairs: [] });
    expect("groups" in plain || "groupBy" in plain).toBe(false);
    expect(
      FactoryScorecard.safeParse({ ...grouped, groups: [{ ...epic, blocked: -1 }] }).success,
    ).toBe(false);
    expect(
      FactoryScorecard.safeParse({ ...grouped, groups: [{ ...epic, group: { id: "", name: "" } }] })
        .success,
    ).toBe(false);
  });

  it("carries a work item's parent, epic and cycle, absent where the tracker has none", () => {
    const work = {
      id: "i1",
      title: "Board lanes",
      workKey: "issue:CDEN-54",
      issue: null,
      pr: null,
      score: null,
      sessionId: null,
      stage: "backlog",
      source: "issue",
      reason: null,
      note: null,
      updatedAt: ts,
    } as const;
    const placed = FactoryWorkItem.parse({
      ...work,
      parentKey: "CDEN-6",
      epic: { id: "CDEN-6", name: "Factory on trackers" },
      cycle: { id: "17", name: "Cycle 4" },
    });
    expect(FactoryWorkItem.parse(JSON.parse(JSON.stringify(placed)))).toEqual(placed);
    const flat = FactoryWorkItem.parse(work);
    expect(["parentKey", "epic", "cycle"].some((k) => k in flat)).toBe(false);
  });

  it("round-trips a digest's groups; one without them parses as before", () => {
    const digest = {
      id: "d1",
      projectId: "p1",
      day: "2026-12-05",
      shipped: [],
      rejected: [],
      spend: { usd: 0, tokens: 0, budgetUsd: null, budgetTokens: null },
      waiting: [],
      text: "",
      createdAt: ts,
    };
    expect("groups" in FactoryDigest.parse(digest)).toBe(false);
    const grouped = FactoryDigest.parse({ ...digest, groups: { epics: [epic, none], cycles: [] } });
    expect(FactoryDigest.parse(JSON.parse(JSON.stringify(grouped)))).toEqual(grouped);
  });

  it("carries a work item's initiative and a digest's initiatives (CDEN-68, FR-L13)", () => {
    const initiative = { id: "Pluggable trackers", name: "Pluggable trackers" };
    expect(FactoryScorecardQuery.parse({ groupBy: "initiative" })).toEqual({
      days: 30,
      groupBy: "initiative",
    });
    const work = FactoryWorkItem.parse({
      id: "i1",
      title: "Initiative lanes",
      workKey: "issue:CDEN-68",
      issue: null,
      pr: null,
      score: null,
      sessionId: null,
      stage: "backlog",
      source: "issue",
      reason: null,
      note: null,
      updatedAt: ts,
      initiative,
    });
    expect(FactoryWorkItem.parse(JSON.parse(JSON.stringify(work)))).toEqual(work);
    expect(work.initiative).toEqual(initiative);
    const groups = {
      epics: [],
      cycles: [],
      initiatives: [{ ...epic, group: initiative }, none],
    };
    const grouped = FactoryScorecard.parse({
      ...card,
      pairs: [],
      groupBy: "initiative",
      groups: groups.initiatives,
    });
    expect(FactoryScorecard.parse(JSON.parse(JSON.stringify(grouped)))).toEqual(grouped);
    const digest = FactoryDigest.parse({
      id: "d1",
      projectId: "p1",
      day: "2026-12-05",
      shipped: [],
      rejected: [],
      spend: { usd: 0, tokens: 0, budgetUsd: null, budgetTokens: null },
      waiting: [],
      text: "",
      createdAt: ts,
      groups,
    });
    expect(FactoryDigest.parse(JSON.parse(JSON.stringify(digest)))).toEqual(digest);
    // A digest written before initiatives (epics and cycles only) still parses, without them.
    const before = FactoryDigest.parse({ ...digest, groups: { epics: [], cycles: [] } });
    expect(before.groups && "initiatives" in before.groups).toBe(false);
  });

  it("takes an optional initiative filter on the issues list and an additive capability", () => {
    expect(GithubIssuesQuery.parse({})).toEqual({ state: "open", limit: 100 });
    expect(GithubIssuesQuery.parse({ initiative: " Billing ", state: "all" })).toEqual({
      state: "all",
      limit: 100,
      initiative: "Billing",
    });
    expect(GithubIssuesQuery.safeParse({ initiative: "" }).success).toBe(false);
    const caps = {
      labels: true,
      createLabels: true,
      stateReasons: true,
      issueTypes: false,
      hierarchy: 0,
      phases: false,
      dependencies: false,
      checklists: false,
      priority: false,
      conditionalPolling: true,
      nativePrLinking: true,
      runnerClaim: true,
    };
    // Capabilities written before the flag (GitHub's) still parse: absent means false.
    expect("initiatives" in TrackerCapabilities.parse(caps)).toBe(false);
    expect(TrackerCapabilities.parse({ ...caps, initiatives: true }).initiatives).toBe(true);
  });
});
