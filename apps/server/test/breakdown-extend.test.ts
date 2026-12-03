import { afterEach, describe, expect, it } from "vitest";
import { decideBreakdown } from "../src/services/trackers/breakdown-approval";
import { breakdownRevisions } from "../src/services/trackers/breakdowns";
import { type BreakdownEnv, createBreakdownEnv } from "./support/breakdown-env";

/**
 * CDEN-250: an approved breakdown takes more children through plan_epic with `extend`. Only the
 * new children are created, approved like a breakdown; without an approval there is nothing to
 * extend, and without `extend` an approved breakdown still refuses a new revision (CDEN-247).
 */

const MORE = [{ title: "Missed task", body: "", checklist: ["works"], blockedBy: [] }];

describe("extending an approved breakdown (CDEN-250)", () => {
  let t: BreakdownEnv;
  afterEach(() => t.close());

  it("adds only the new children once a person approves the extension", async () => {
    t = createBreakdownEnv();
    const { issue, key } = t.epic();
    await t.propose(issue.sequenceNumber);
    await decideBreakdown(t.services, t.project.id, key, { decision: "approve", revision: 1 });
    expect(t.children(issue.id)).toHaveLength(2);

    const ext = await t.planEpic(issue.sequenceNumber, MORE, true);
    expect(ext.isError).toBeFalsy();
    const card = t.card(key);
    expect(card?.status).toBe("open");
    expect(card?.title).toContain("Approve more children for");
    expect(card?.body).toContain("adds 1 children to the approved breakdown (revision 1)");

    await decideBreakdown(t.services, t.project.id, key, { decision: "approve", revision: 2 });
    const titles = t.children(issue.id).map((c) => c.title);
    expect(titles).toHaveLength(3);
    expect(titles).toContain("Missed task");
    expect(t.card(key)?.status).toBe("resolved");
    const revisions = breakdownRevisions(t.services.db, t.project.id, key);
    expect(revisions.map((r) => [r.extendsRevision, r.decision?.state])).toEqual([
      [null, "approved"],
      [1, "approved"],
    ]);
    // The extension is applied once too.
    const again = await decideBreakdown(t.services, t.project.id, key, {
      decision: "approve",
      revision: 2,
    }).catch((e: { code?: string }) => e.code);
    expect(again).toBe("breakdown_not_pending");
    expect(t.children(issue.id)).toHaveLength(3);
  });

  it("asks for changes on an extension with extend in the PM's instructions", async () => {
    t = createBreakdownEnv();
    const { issue, key } = t.epic();
    await t.propose(issue.sequenceNumber);
    await decideBreakdown(t.services, t.project.id, key, { decision: "approve", revision: 1 });
    await t.planEpic(issue.sequenceNumber, MORE, true);
    await decideBreakdown(t.services, t.project.id, key, {
      decision: "request_changes",
      revision: 2,
      feedback: "One more",
    });
    expect(t.toPm).toHaveBeenCalledWith(
      t.project.id,
      expect.stringContaining("extend: true"),
      expect.anything(),
    );
  });

  it("a dark factory creates an extension's children at once", async () => {
    t = createBreakdownEnv();
    t.setMode("dark_factory");
    const { issue } = t.epic();
    await t.propose(issue.sequenceNumber);
    const ext = await t.planEpic(issue.sequenceNumber, MORE, true);
    expect(ext.isError).toBeFalsy();
    expect(JSON.parse(ext.text).created).toHaveLength(1);
    expect(t.children(issue.id)).toHaveLength(3);
  });

  it("refuses extend before any approval", async () => {
    t = createBreakdownEnv();
    const { issue, key } = t.epic();
    const out = await t.planEpic(issue.sequenceNumber, MORE, true);
    expect(out.isError).toBe(true);
    expect(out.text).toContain("nothing to extend");
    expect(breakdownRevisions(t.services.db, t.project.id, key)).toHaveLength(0);
  });
});
