import { afterEach, describe, expect, it, vi } from "vitest";
import { breakdownState, decideBreakdown } from "../src/services/trackers/breakdown-approval";
import { resumable } from "../src/services/trackers/breakdowns";
import { type BreakdownEnv, createBreakdownEnv } from "./support/breakdown-env";

/**
 * CDEN-257: while an approval is still creating its children, the breakdown reads as applying
 * (the issue's lock is held), so the card says so instead of offering Resume. Once the lock is
 * released with children still missing, it reads as stopped and can be resumed.
 */
describe("an approval in progress reads as applying (CDEN-257)", () => {
  let t: BreakdownEnv;
  afterEach(() => t.close());

  it("is applying, not resumable, while its lock is held; resumable once released", async () => {
    t = createBreakdownEnv();
    const { issue, key } = t.epic();
    await t.propose(issue.sequenceNumber);
    let release = () => {};
    const open = new Promise<void>((r) => {
      release = r;
    });
    let enter = () => {};
    const entered = new Promise<void>((r) => {
      enter = r;
    });
    vi.spyOn(t.tracker, "createIssue").mockImplementation(async () => {
      enter();
      await open;
      throw new Error("itsaplan answered 503");
    });
    const approving = decideBreakdown(t.services, t.project.id, key, {
      decision: "approve",
      revision: 1,
    }).then(
      () => null,
      (error: unknown) => error,
    );
    await entered;

    const during = breakdownState(t.services, t.project.id, key);
    expect(during.applying).toBe(true);
    expect(during.revisions[0]?.decision).toMatchObject({ state: "approved", createdKeys: [] });
    await expect(
      decideBreakdown(t.services, t.project.id, key, { decision: "resume", revision: 1 }),
    ).rejects.toMatchObject({ status: 409, code: "breakdown_busy" });

    release();
    expect(await approving).toMatchObject({ code: "breakdown_apply_failed" });
    const after = breakdownState(t.services, t.project.id, key);
    expect(after.applying).toBe(false);
    const latest = after.revisions.at(-1);
    expect(latest && resumable(latest)).toBe(true);
  });
});
