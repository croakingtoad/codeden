import { afterEach, describe, expect, it, vi } from "vitest";
import { projectBreakdownRoutes } from "../src/routes/breakdowns";
import { errorResponse } from "../src/routes/validate";
import { ServiceError } from "../src/services/errors";
import { decideBreakdown } from "../src/services/trackers/breakdown-approval";
import { breakdownRevisions } from "../src/services/trackers/breakdowns";
import { type BreakdownEnv, createBreakdownEnv } from "./support/breakdown-env";

/**
 * CDEN-246 (FR-L8, NFR-5/NFR-6): a failed tracker or PM call doesn't strand a breakdown decision.
 * The card closes only once the action succeeded; a PM that can't be told leaves nothing recorded
 * so the person can decide again; an approval that stops part way says, on the card and in the
 * dark factory's decision, which children exist and that the rest wasn't created.
 */

const failure = async (p: Promise<unknown>) => {
  const error = await p.then(
    () => null,
    (e: unknown) => e,
  );
  expect(error).toBeInstanceOf(ServiceError);
  return error as ServiceError;
};

describe("breakdown decisions survive a failed call (CDEN-246)", () => {
  let t: BreakdownEnv;
  afterEach(() => t.close());

  /** The tracker fails creating the second child, once. */
  function failSecondChild(): void {
    const create = t.tracker.createIssue.bind(t.tracker);
    let calls = 0;
    vi.spyOn(t.tracker, "createIssue").mockImplementation(async (...args) => {
      calls += 1;
      if (calls === 2) throw new Error("itsaplan answered 503");
      return create(...args);
    });
  }

  it("keeps the card open while the children are created, and closes it after", async () => {
    t = createBreakdownEnv();
    const { issue, key } = t.epic();
    await t.propose(issue.sequenceNumber);
    const create = t.tracker.createIssue.bind(t.tracker);
    const seen: (string | undefined)[] = [];
    vi.spyOn(t.tracker, "createIssue").mockImplementation(async (...args) => {
      seen.push(t.card(key)?.status);
      return create(...args);
    });
    await decideBreakdown(t.services, t.project.id, key, { decision: "approve", revision: 1 });
    expect(seen).toEqual(["open", "open"]);
    expect(t.card(key)?.status).toBe("resolved");
  });

  it("an approval that stops part way keeps the card open and says which children exist", async () => {
    t = createBreakdownEnv();
    const { issue, key } = t.epic();
    await t.propose(issue.sequenceNumber);
    failSecondChild();
    const error = await failure(
      decideBreakdown(t.services, t.project.id, key, { decision: "approve", revision: 1 }),
    );
    const [first] = t.children(issue.id);
    const firstKey = `${t.fake.projectKey}-${first?.sequenceNumber}`;
    expect(error.status).toBe(502);
    expect(error.code).toBe("breakdown_apply_failed");
    expect(error.message).toContain(`created 1 of 2 children (${firstKey})`);
    expect(error.message).toContain("itsaplan answered 503");
    expect(t.children(issue.id)).toHaveLength(1);

    const card = t.card(key);
    expect(card?.status).toBe("open");
    expect(card?.title).toBe(`Approval stopped part way: ${key}`);
    expect(card?.body).toContain(`created 1 of 2 children (${firstKey})`);
    expect(breakdownRevisions(t.services.db, t.project.id, key)[0]?.decision).toMatchObject({
      state: "approved",
      createdKeys: [firstKey],
      applyError: "itsaplan answered 503",
    });

    // Approving again creates nothing twice and says why, rather than a bare "already decided".
    const again = await failure(
      decideBreakdown(t.services, t.project.id, key, { decision: "approve", revision: 1 }),
    );
    expect(again.status).toBe(409);
    expect(again.code).toBe("breakdown_apply_failed");
    expect(again.message).toContain(`created 1 of 2 children (${firstKey})`);
    expect(t.children(issue.id)).toHaveLength(1);
  });

  it("answers a stopped approval over HTTP with 502 and the account of it", async () => {
    t = createBreakdownEnv();
    const { issue, key } = t.epic();
    await t.propose(issue.sequenceNumber);
    failSecondChild();
    const app = projectBreakdownRoutes(t.services).onError((e, c) => errorResponse(e, c));
    const res = await app.request(`/${t.project.id}/breakdowns/${key}/decision`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ decision: "approve", revision: 1 }),
    });
    expect(res.status).toBe(502);
    expect(await res.json()).toMatchObject({ error: { code: "breakdown_apply_failed" } });
  });

  it("asking for changes when the PM can't be told records nothing and can be retried", async () => {
    t = createBreakdownEnv();
    const { issue, key } = t.epic();
    await t.propose(issue.sequenceNumber);
    t.toPm.mockRejectedValueOnce(new Error("the PM session could not start"));
    const req = { decision: "request_changes", revision: 1, feedback: "Split the API." } as const;
    const error = await failure(decideBreakdown(t.services, t.project.id, key, req));
    expect(error.status).toBe(502);
    expect(error.code).toBe("pm_unreachable");
    expect(error.message).toContain("the PM session could not start");
    expect(breakdownRevisions(t.services.db, t.project.id, key)[0]?.decision).toBeNull();
    expect(t.card(key)?.status).toBe("open");

    await decideBreakdown(t.services, t.project.id, key, req);
    expect(t.toPm).toHaveBeenCalledTimes(2);
    expect(breakdownRevisions(t.services.db, t.project.id, key)[0]?.decision).toMatchObject({
      state: "changes_requested",
      feedback: "Split the API.",
    });
    expect(t.card(key)?.status).toBe("resolved");
  });

  it("done editing when the PM can't be told stays in editing, to finish again", async () => {
    t = createBreakdownEnv();
    const { issue, key } = t.epic();
    await t.propose(issue.sequenceNumber);
    await decideBreakdown(t.services, t.project.id, key, {
      decision: "edit_in_tracker",
      revision: 1,
    });
    t.toPm.mockRejectedValueOnce(new Error("the PM session could not start"));
    const error = await failure(
      decideBreakdown(t.services, t.project.id, key, { decision: "edited", revision: 1 }),
    );
    expect(error.code).toBe("pm_unreachable");
    expect(breakdownRevisions(t.services.db, t.project.id, key)[0]?.decision?.state).toBe(
      "editing",
    );
    expect(t.card(key)?.status).toBe("open");

    await decideBreakdown(t.services, t.project.id, key, { decision: "edited", revision: 1 });
    expect(breakdownRevisions(t.services.db, t.project.id, key)[0]?.decision?.state).toBe("edited");
    expect(t.card(key)?.status).toBe("resolved");
  });

  it("a dark factory records an approval that stopped part way as its decision", async () => {
    t = createBreakdownEnv();
    t.setMode("dark_factory");
    const { issue, key } = t.epic();
    failSecondChild();
    const out = await t.planEpic(issue.sequenceNumber);
    expect(out.isError).toBe(true);
    expect(out.text).toContain("created 1 of 2 children");
    const decisions = t.factoryDecisions();
    expect(decisions).toHaveLength(1);
    expect(decisions[0]?.body).toContain("Approved, but stopped");
    expect(decisions[0]?.body).toContain("itsaplan answered 503");
    expect(breakdownRevisions(t.services.db, t.project.id, key)[0]?.decision).toMatchObject({
      state: "approved",
      by: "factory",
      applyError: "itsaplan answered 503",
    });
    // A retry by the PM is refused and says the approval stopped: nothing is created twice.
    const retry = await t.planEpic(issue.sequenceNumber);
    expect(retry.isError).toBe(true);
    expect(retry.text).toContain("then stopped (itsaplan answered 503)");
    expect(t.children(issue.id)).toHaveLength(1);
  });
});
