import { describe, expect, it } from "vitest";
import {
  FactoryItemStepTimes,
  FactoryStepTimes,
  FactoryStepTimesQuery,
  factoryTimeStep,
  PIPELINE_TIMED_STEPS,
  type TimeStepInput,
} from "../src";
import { ts } from "./fixtures";

const item = (patch: Partial<TimeStepInput>): TimeStepInput => ({
  stage: "building",
  type: "bug",
  investigation: null,
  checks: [],
  review: null,
  attempts: 0,
  ...patch,
});

const reproduced = {
  kind: "reproduction" as const,
  outcome: "reproduced" as const,
  summary: "s",
  details: null,
  testPath: null,
  at: ts,
};

const check = (name: string, state: string) => ({ name, state });

describe("factory time per step", () => {
  it("reads the range from the query string, 30 days by default", () => {
    expect(FactoryStepTimesQuery.parse({})).toEqual({ range: "30d" });
    for (const range of ["7d", "30d", "all"]) {
      expect(FactoryStepTimesQuery.parse({ range })).toEqual({ range });
    }
    for (const range of ["90d", "7", ""]) {
      expect(FactoryStepTimesQuery.safeParse({ range }).success).toBe(false);
    }
  });

  it("times each pipeline step, revise rounds and the review split in two", () => {
    expect(factoryTimeStep(item({ stage: "backlog" }))).toBe("queued");
    expect(factoryTimeStep(item({}))).toBe("reproduce");
    expect(factoryTimeStep(item({ type: "feature" }))).toBe("analyze");
    expect(factoryTimeStep(item({ investigation: reproduced }))).toBe("implement");
    expect(factoryTimeStep(item({ investigation: reproduced, attempts: 1 }))).toBe("revise");
    const verifying = { stage: "verifying", investigation: reproduced };
    expect(factoryTimeStep(item(verifying))).toBe("review");
    expect(
      factoryTimeStep(
        item({ ...verifying, checks: [check("review", "pending"), check("ci", "pass")] }),
      ),
    ).toBe("review");
    expect(
      factoryTimeStep(
        item({ ...verifying, checks: [check("review", "pass"), check("ci", "pending")] }),
      ),
    ).toBe("checks");
    // A docs-only change skips the review: straight to the other checks.
    expect(
      factoryTimeStep(
        item({
          ...verifying,
          type: "docs",
          checks: [check("review", "skipped"), check("ci", "pending")],
        }),
      ),
    ).toBe("checks");
    // A failed check waits for the builder's revise round.
    expect(
      factoryTimeStep(
        item({ ...verifying, checks: [check("review", "fail"), check("ci", "pass")] }),
      ),
    ).toBe("revise");
    expect(
      factoryTimeStep(
        item({ ...verifying, checks: [check("review", "pass"), check("ci", "pass")] }),
      ),
    ).toBe("merge");
    expect(factoryTimeStep(item({ stage: "watching" }))).toBe("merge");
    expect(factoryTimeStep(item({ stage: "merged" }))).toBe("done");
    expect(factoryTimeStep(item({ stage: "failed" }))).toBe("stopped");
    expect(factoryTimeStep(item({ stage: "candidate", type: null }))).toBe("intake");
  });

  it("round-trips a report and an item's breakdown", () => {
    const zero = { totalMs: 0, averageMs: null, medianMs: null };
    const report: FactoryStepTimes = {
      projectId: "p1",
      range: "7d",
      since: ts,
      until: ts,
      pipelines: (["bug", "feature", "docs"] as const).map((type) => ({
        type,
        items: type === "bug" ? 2 : 0,
        steps: PIPELINE_TIMED_STEPS[type].map((step) => ({
          step,
          items: type === "bug" ? 2 : 0,
          current: 0,
          elapsed: type === "bug" ? { totalMs: 90_000, averageMs: 45_000, medianMs: 45_000 } : zero,
          agent: zero,
        })),
      })),
    };
    expect(FactoryStepTimes.parse(JSON.parse(JSON.stringify(report)))).toEqual(report);
    expect(FactoryStepTimes.safeParse({ ...report, range: "90d" }).success).toBe(false);

    const breakdown: FactoryItemStepTimes = {
      itemId: "i1",
      type: null,
      until: ts,
      steps: [{ step: "review", visits: 2, current: true, elapsedMs: 1_000, agentMs: 400 }],
    };
    expect(FactoryItemStepTimes.parse(JSON.parse(JSON.stringify(breakdown)))).toEqual(breakdown);
    expect(
      FactoryItemStepTimes.safeParse({
        ...breakdown,
        steps: [{ ...breakdown.steps[0], visits: 0 }],
      }).success,
    ).toBe(false);
  });
});
