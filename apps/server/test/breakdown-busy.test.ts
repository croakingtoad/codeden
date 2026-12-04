import { afterEach, describe, expect, it, vi } from "vitest";
import { decideBreakdown } from "../src/services/trackers/breakdown-approval";
import { breakdownRevisions } from "../src/services/trackers/breakdowns";
import { type BreakdownEnv, createBreakdownEnv } from "./support/breakdown-env";

/**
 * CDEN-251: one decision or apply per issue at a time (`breakdown_busy`). A second one that
 * arrives while the first is still awaiting the PM or the tracker is refused, so nothing is
 * recorded or created twice.
 */

/** A promise that stays pending until `release`; `entered` resolves once it is reached. */
function gate() {
  let release = () => {};
  let enter = () => {};
  const open = new Promise<void>((r) => {
    release = r;
  });
  const entered = new Promise<void>((r) => {
    enter = r;
  });
  return { open, entered, enter, release };
}

describe("one breakdown decision per issue at a time (CDEN-251)", () => {
  let t: BreakdownEnv;
  afterEach(() => t.close());

  it("refuses an approve while 'ask for changes' is still telling the PM", async () => {
    t = createBreakdownEnv();
    const { issue, key } = t.epic();
    await t.propose(issue.sequenceNumber);
    const pm = gate();
    t.toPm.mockImplementationOnce(async () => {
      pm.enter();
      await pm.open;
      return { status: "queued" };
    });
    const asking = decideBreakdown(t.services, t.project.id, key, {
      decision: "request_changes",
      revision: 1,
      feedback: "Split the API child.",
    });
    await pm.entered;
    for (const req of [
      { decision: "approve", revision: 1 },
      { decision: "request_changes", revision: 1, feedback: "Again." },
    ] as const) {
      await expect(decideBreakdown(t.services, t.project.id, key, req)).rejects.toMatchObject({
        status: 409,
        code: "breakdown_busy",
      });
    }
    pm.release();
    await asking;
    expect(t.children(issue.id)).toEqual([]);
    expect(t.toPm).toHaveBeenCalledTimes(1);
    const revisions = breakdownRevisions(t.services.db, t.project.id, key);
    expect(revisions).toHaveLength(1);
    expect(revisions[0]?.decision).toMatchObject({
      state: "changes_requested",
      feedback: "Split the API child.",
      createdKeys: [],
    });
  });

  it("refuses a second resume while the first is still creating the missing child", async () => {
    t = createBreakdownEnv();
    const { issue, key } = t.epic();
    await t.propose(issue.sequenceNumber, [
      { title: "Schema", body: "", checklist: [], type: "task" },
      { title: "API", body: "", checklist: [], type: "feature", blockedBy: [0] },
      { title: "UI", body: "", checklist: [], type: "feature", blockedBy: [1] },
    ]);
    // The approval stops at the third child: two exist, the card offers to resume.
    const create = t.tracker.createIssue.bind(t.tracker);
    let calls = 0;
    vi.spyOn(t.tracker, "createIssue").mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 3) throw new Error("itsaplan answered 503");
      return create(...args);
    });
    await expect(
      decideBreakdown(t.services, t.project.id, key, { decision: "approve", revision: 1 }),
    ).rejects.toMatchObject({ code: "breakdown_apply_failed" });
    vi.restoreAllMocks();
    expect(t.children(issue.id)).toHaveLength(2);

    // The resume holds in the tracker while a second resume arrives.
    const tracker = gate();
    const held = vi.spyOn(t.tracker, "createIssue").mockImplementation(async (...args) => {
      tracker.enter();
      await tracker.open;
      return create(...args);
    });
    const resuming = decideBreakdown(t.services, t.project.id, key, {
      decision: "resume",
      revision: 1,
    });
    await tracker.entered;
    const second = decideBreakdown(t.services, t.project.id, key, {
      decision: "resume",
      revision: 1,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    tracker.release();
    await resuming;
    expect(await second).toMatchObject({ status: 409, code: "breakdown_busy" });
    expect(held).toHaveBeenCalledTimes(1);
    expect(t.children(issue.id).map((c) => c.title)).toEqual(["Schema", "API", "UI"]);
    expect(breakdownRevisions(t.services.db, t.project.id, key)[0]?.decision).toMatchObject({
      state: "approved",
    });
  });
});
