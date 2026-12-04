import { afterEach, describe, expect, it, vi } from "vitest";
import { ServiceError } from "../src/services/errors";
import { decideBreakdown } from "../src/services/trackers/breakdown-approval";
import {
  breakdownRevisions,
  decideRevision,
  proposeBreakdown,
} from "../src/services/trackers/breakdowns";
import { type BreakdownEnv, createBreakdownEnv } from "./support/breakdown-env";

/**
 * CDEN-247 (FR-L8, NFR-5): an epic's breakdown creates its children at most once. Once a revision
 * is approved (or being applied), plan_epic takes no new revision and no other revision is decided
 * on, in every mode, across concurrent calls and from the stored decisions after a restart.
 */

const ONE = [{ title: "Only", body: "", checklist: [], type: null, phase: null, blockedBy: [] }];

const refusal = async (p: Promise<unknown>) => {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ServiceError);
  return error as ServiceError;
};

describe("a breakdown is applied once (CDEN-247)", () => {
  let t: BreakdownEnv;
  afterEach(() => t.close());

  it("a dark factory refuses a second plan_epic with children: nothing is created twice", async () => {
    t = createBreakdownEnv();
    t.setMode("dark_factory");
    const { issue, key } = t.epic();
    const first = await t.propose(issue.sequenceNumber);
    const again = await t.planEpic(issue.sequenceNumber);
    expect(again.isError).toBe(true);
    expect(again.text).toContain(
      `Revision 1 of ${key}'s breakdown was approved and created ${first.created?.join(", ")}`,
    );
    expect(t.children(issue.id)).toHaveLength(2);
    expect(breakdownRevisions(t.services.db, t.project.id, key)).toHaveLength(1);
    expect(t.factoryDecisions()).toHaveLength(1);
  });

  it("two concurrent plan_epic calls in a dark factory create one set of children", async () => {
    t = createBreakdownEnv();
    t.setMode("dark_factory");
    const { issue } = t.epic();
    const results = await Promise.all([
      t.planEpic(issue.sequenceNumber),
      t.planEpic(issue.sequenceNumber),
    ]);
    expect(results.map((r) => r.isError ?? false).sort()).toEqual([false, true]);
    expect(t.children(issue.id)).toHaveLength(2);
  });

  for (const mode of ["manual", "assisted", "software_factory"] as const) {
    it(`refuses a new revision after an approval in ${mode} mode and leaves the inbox closed`, async () => {
      t = createBreakdownEnv();
      t.setMode(mode);
      const { issue, key } = t.epic();
      await t.propose(issue.sequenceNumber);
      await decideBreakdown(t.services, t.project.id, key, { decision: "approve", revision: 1 });
      const again = await t.planEpic(issue.sequenceNumber);
      expect(again.isError).toBe(true);
      expect(again.text).toContain("an issue's breakdown is applied once");
      expect(t.card(key)?.status).toBe("resolved");
      expect(breakdownRevisions(t.services.db, t.project.id, key)).toHaveLength(1);
      expect(t.children(issue.id)).toHaveLength(2);
    });
  }

  it("refuses a proposal and any other decision while an approval is still creating children", async () => {
    t = createBreakdownEnv();
    const { issue, key } = t.epic();
    await t.propose(issue.sequenceNumber);
    const create = t.tracker.createIssue.bind(t.tracker);
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    vi.spyOn(t.tracker, "createIssue").mockImplementation(async (...args) => {
      await gate;
      return create(...args);
    });
    const approving = decideBreakdown(t.services, t.project.id, key, {
      decision: "approve",
      revision: 1,
    });
    expect((await t.planEpic(issue.sequenceNumber)).isError).toBe(true);
    const second = await refusal(
      decideBreakdown(t.services, t.project.id, key, { decision: "approve", revision: 1 }),
    );
    expect(second.status).toBe(409);
    release();
    await approving;
    expect(t.children(issue.id)).toHaveLength(2);
  });

  it("holds after a restart: an approval the restart cut short still refuses proposals and decisions", async () => {
    t = createBreakdownEnv();
    const { issue, key } = t.epic();
    const deps = { db: t.services.db, store: t.services.store };
    const ref = { projectId: t.project.id, issueKey: key, issueNumber: issue.sequenceNumber };
    const r1 = proposeBreakdown(deps, { ...ref, children: ONE });
    // Written before this fix: revision 2 was taken while revision 1's apply was under way.
    const r2 = proposeBreakdown(deps, { ...ref, children: ONE });
    decideRevision(t.services.store, r1, {
      state: "approved",
      by: "user",
      at: new Date().toISOString(),
      feedback: null,
      createdKeys: [],
    });
    const decided = await refusal(
      decideBreakdown(t.services, t.project.id, key, {
        decision: "approve",
        revision: r2.revision,
      }),
    );
    expect(decided.code).toBe("breakdown_applied");
    expect(decided.message).toContain("created none of its children yet");
    expect(() => proposeBreakdown(deps, { ...ref, children: ONE })).toThrow(/applied once/);
    expect((await t.planEpic(issue.sequenceNumber)).isError).toBe(true);
    expect(t.children(issue.id)).toHaveLength(0);
  });
});
