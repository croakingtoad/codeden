import { afterEach, describe, expect, it, vi } from "vitest";
import { ServiceError } from "../src/services/errors";
import {
  decideBreakdown,
  resumeInterruptedApprovals,
} from "../src/services/trackers/breakdown-approval";
import { breakdownRevisions, decideRevision } from "../src/services/trackers/breakdowns";
import { type BreakdownEnv, createBreakdownEnv } from "./support/breakdown-env";

/**
 * CDEN-67 (FR-L8, NFR-5): an approval that stopped part way, on a tracker error or cut short by a
 * restart, is resumed and creates only the missing children, never one twice, with their waits;
 * the parent becomes an epic whose children enter the lifecycle scheduler; and plan_epic refuses a
 * child's cycle the project doesn't have (CDEN-189).
 */

const THREE = [
  { title: "Schema", body: "Add the table.", checklist: ["migration is additive"], type: "task" },
  { title: "API", body: "Serve it.", checklist: [], type: "feature", blockedBy: [0] },
  { title: "UI", body: "", checklist: [], type: "feature", blockedBy: [0, 1] },
];

describe("resuming a breakdown approval (CDEN-67)", () => {
  let t: BreakdownEnv;
  afterEach(() => {
    vi.useRealTimers();
    t.close();
  });

  /** Approve before the fake's clock (2026-12-01T09:00Z), so the children it creates come after. */
  const approveBeforeTheFakesClock = () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-01T08:00:00.000Z"));
  };

  const keyOf = (n: number) => `${t.fake.projectKey}-${n}`;
  const childKeys = (epicId: number) =>
    t
      .children(epicId)
      .map((c) => keyOf(c.sequenceNumber))
      .sort();
  const decisionOf = (key: string) =>
    breakdownRevisions(t.services.db, t.project.id, key)[0]?.decision;
  /** The `blocked_by` links of a child, as keys of the issues it waits for. */
  const waitsOf = (childId: number) =>
    t.fake.links
      .flatMap((l) =>
        l.kind === "blocks" && l.to === childId
          ? [l.from]
          : l.kind === "blocked_by" && l.from === childId
            ? [l.to]
            : [],
      )
      .map((id) => keyOf(t.fake.issues.get(id)?.sequenceNumber ?? 0))
      .sort();

  /** The tracker fails creating the `nth` child, once. */
  function failChild(nth: number): void {
    const create = t.tracker.createIssue.bind(t.tracker);
    let calls = 0;
    vi.spyOn(t.tracker, "createIssue").mockImplementation(async (...args) => {
      calls += 1;
      if (calls === nth) throw new Error("itsaplan answered 503");
      return create(...args);
    });
  }

  /** Approve; the third child fails, so the first two exist. */
  async function stopAfterTwo() {
    const { issue, key } = t.epic();
    await t.propose(issue.sequenceNumber, THREE);
    failChild(3);
    await expect(
      decideBreakdown(t.services, t.project.id, key, { decision: "approve", revision: 1 }),
    ).rejects.toBeInstanceOf(ServiceError);
    vi.restoreAllMocks();
    expect(t.children(issue.id)).toHaveLength(2);
    return { issue, key };
  }

  it("resumes a stopped approval from the card: creates only the missing child, with its waits", async () => {
    t = createBreakdownEnv();
    const { issue, key } = await stopAfterTwo();
    const create = vi.spyOn(t.tracker, "createIssue");
    const res = await decideBreakdown(t.services, t.project.id, key, {
      decision: "resume",
      revision: 1,
    });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[1].title).toBe("UI");
    const children = t.children(issue.id);
    expect(children).toHaveLength(3);
    const ui = children.find((c) => c.title === "UI");
    const [schema, api] = ["Schema", "API"].map((title) =>
      keyOf(children.find((c) => c.title === title)?.sequenceNumber ?? 0),
    );
    expect(waitsOf(ui?.id ?? 0)).toEqual([schema, api].sort());
    expect(res.revisions[0]?.decision).toMatchObject({ state: "approved", by: "user" });
    expect(res.revisions[0]?.decision?.applyError).toBeUndefined();
    expect(res.revisions[0]?.decision?.createdKeys).toHaveLength(3);
    expect(t.card(key)?.status).toBe("resolved");

    // Done: nothing left to resume, and approving again is still refused (CDEN-247).
    for (const decision of ["resume", "approve"] as const) {
      await expect(
        decideBreakdown(t.services, t.project.id, key, { decision, revision: 1 }),
      ).rejects.toMatchObject({ status: 409 });
    }
    expect(t.children(issue.id)).toHaveLength(3);
  });

  it("after a restart cut the apply short (no keys stored, no error), startup creates only the rest", async () => {
    t = createBreakdownEnv();
    approveBeforeTheFakesClock();
    const { issue, key } = await stopAfterTwo();
    // What a restart leaves: the approval recorded before the first child, nothing after it.
    const latest = breakdownRevisions(t.services.db, t.project.id, key)[0];
    if (!latest?.decision) throw new Error("no decision");
    decideRevision(t.services.store, latest, {
      ...latest.decision,
      createdKeys: [],
      applyError: null,
    });
    // A person renamed nothing but stripped the mark from one body: it is still found by title.
    const first = t.children(issue.id).find((c) => c.title === "Schema");
    if (first) first.description = "Add the table.";
    const before = childKeys(issue.id);

    await resumeInterruptedApprovals(t.services);
    expect(t.children(issue.id)).toHaveLength(3);
    expect(childKeys(issue.id).filter((k) => !before.includes(k))).toHaveLength(1);
    expect(decisionOf(key)?.createdKeys).toHaveLength(3);
    expect(t.card(key)?.status).toBe("resolved");

    // Resuming again finds them all and creates nothing.
    await resumeInterruptedApprovals(t.services);
    expect(t.children(issue.id)).toHaveLength(3);
  });

  it("never claims a person's older unmarked child with a proposal child's title (CDEN-256)", async () => {
    t = createBreakdownEnv();
    const { issue, key } = t.epic();
    // A person filed "UI" under the epic before anything was approved.
    const theirs = t.fake.addIssue({ title: "UI", description: "Their own UI issue." });
    theirs.parentId = issue.id;
    const theirKey = keyOf(theirs.sequenceNumber);
    await t.propose(issue.sequenceNumber, THREE);
    // Approved after their issue (real time is later than the fake's clock); the third child fails.
    failChild(3);
    await expect(
      decideBreakdown(t.services, t.project.id, key, { decision: "approve", revision: 1 }),
    ).rejects.toBeInstanceOf(ServiceError);
    vi.restoreAllMocks();

    const create = vi.spyOn(t.tracker, "createIssue");
    await decideBreakdown(t.services, t.project.id, key, { decision: "resume", revision: 1 });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[1].title).toBe("UI");
    expect(t.children(issue.id).filter((c) => c.title === "UI")).toHaveLength(2);
    expect(decisionOf(key)?.createdKeys).toHaveLength(3);
    expect(decisionOf(key)?.createdKeys).not.toContain(theirKey);
    expect(waitsOf(theirs.id)).toEqual([]);
    expect(t.fake.links.some((l) => l.from === theirs.id || l.to === theirs.id)).toBe(false);
  });

  /**
   * Approve; the tracker creates the "UI" child, then the call fails. A person strips its mark and
   * the child is dated `offsetMs` from the approval (CDEN-267, CDEN-268). Optionally a person's own
   * older "UI" sits under the epic too.
   */
  async function stopWithUnmarkedUi(offsetMs: number, withTheirs = false) {
    const { issue, key } = t.epic();
    const theirs = withTheirs ? t.fake.addIssue({ title: "UI", description: "Theirs." }) : null;
    if (theirs) theirs.parentId = issue.id;
    await t.propose(issue.sequenceNumber, THREE);
    const create = t.tracker.createIssue.bind(t.tracker);
    let calls = 0;
    vi.spyOn(t.tracker, "createIssue").mockImplementation(async (...args) => {
      const made = await create(...args);
      calls += 1;
      if (calls === 3) throw new Error("itsaplan answered 503");
      return made;
    });
    await expect(
      decideBreakdown(t.services, t.project.id, key, { decision: "approve", revision: 1 }),
    ).rejects.toBeInstanceOf(ServiceError);
    vi.restoreAllMocks();
    const at = decisionOf(key)?.at ?? "";
    const ours = t.children(issue.id).find((c) => c.title === "UI" && c.id !== theirs?.id);
    if (!ours || !at) throw new Error("no UI child or approval");
    ours.description = "";
    ours.createdAt = new Date(Date.parse(at) + offsetMs).toISOString();
    if (theirs) theirs.createdAt = new Date(Date.parse(at) - 60 * 60_000).toISOString();
    return { issue, key, ours, theirs };
  }

  it("claims CodeDen's unmarked UI over a person's older one with the same title (CDEN-268)", async () => {
    t = createBreakdownEnv();
    const { issue, key, ours, theirs } = await stopWithUnmarkedUi(1000, true);
    if (!theirs) throw new Error("no person's issue");
    const create = vi.spyOn(t.tracker, "createIssue");
    await decideBreakdown(t.services, t.project.id, key, { decision: "resume", revision: 1 });
    expect(create).not.toHaveBeenCalled();
    expect(t.children(issue.id).filter((c) => c.title === "UI")).toHaveLength(2);
    expect(decisionOf(key)?.createdKeys).toContain(keyOf(ours.sequenceNumber));
    expect(decisionOf(key)?.createdKeys).not.toContain(keyOf(theirs.sequenceNumber));
    expect(t.fake.links.some((l) => l.from === theirs.id || l.to === theirs.id)).toBe(false);
  });

  it("never claims by title a child with no createdAt (CDEN-268)", async () => {
    t = createBreakdownEnv();
    const { issue, key, ours } = await stopWithUnmarkedUi(1000);
    const get = t.tracker.getIssue.bind(t.tracker);
    vi.spyOn(t.tracker, "getIssue").mockImplementation(async (...args) => {
      const found = await get(...args);
      return found.key === keyOf(ours.sequenceNumber) ? { ...found, createdAt: null } : found;
    });
    const create = vi.spyOn(t.tracker, "createIssue");
    await decideBreakdown(t.services, t.project.id, key, { decision: "resume", revision: 1 });
    expect(create).toHaveBeenCalledTimes(1);
    expect(create.mock.calls[0]?.[1].title).toBe("UI");
    expect(t.children(issue.id).filter((c) => c.title === "UI")).toHaveLength(2);
    expect(decisionOf(key)?.createdKeys).not.toContain(keyOf(ours.sequenceNumber));
  });

  it.each([
    ["claims a child dated up to 2 minutes before the approval", -2 * 60_000, 0],
    ["does not claim one dated further back", -2 * 60_000 - 1000, 1],
  ])("tolerates tracker clock lag (CDEN-267): %s", async (_name, offsetMs, creates) => {
    t = createBreakdownEnv();
    const { issue, key, ours } = await stopWithUnmarkedUi(offsetMs);
    const create = vi.spyOn(t.tracker, "createIssue");
    await decideBreakdown(t.services, t.project.id, key, { decision: "resume", revision: 1 });
    expect(create).toHaveBeenCalledTimes(creates);
    expect(t.children(issue.id).filter((c) => c.title === "UI")).toHaveLength(1 + creates);
    expect(decisionOf(key)?.createdKeys?.includes(keyOf(ours.sequenceNumber))).toBe(!creates);
  });

  it("restores a found child's missing wait, and leaves a tracker-stopped approval to a person at startup", async () => {
    t = createBreakdownEnv();
    const { issue, key } = await stopAfterTwo();
    // The API child lost its wait on Schema (say its links step failed).
    const api = t.children(issue.id).find((c) => c.title === "API");
    const wait = t.fake.links.findIndex((l) => l.from === api?.id || l.to === api?.id);
    expect(wait).toBeGreaterThanOrEqual(0);
    t.fake.links.splice(wait, 1);
    expect(waitsOf(api?.id ?? 0)).toEqual([]);
    // The stored approval carries the tracker's error: startup leaves it for the person.
    await resumeInterruptedApprovals(t.services);
    expect(t.children(issue.id)).toHaveLength(2);
    expect(decisionOf(key)?.applyError).toBe("itsaplan answered 503");

    await decideBreakdown(t.services, t.project.id, key, { decision: "resume", revision: 1 });
    const schema = t.children(issue.id).find((c) => c.title === "Schema");
    expect(waitsOf(api?.id ?? 0)).toEqual([keyOf(schema?.sequenceNumber ?? 0)]);
    expect(t.children(issue.id)).toHaveLength(3);
  });

  it("refuses to resume a revision that wasn't approved", async () => {
    t = createBreakdownEnv();
    const { issue, key } = t.epic();
    await t.propose(issue.sequenceNumber);
    await expect(
      decideBreakdown(t.services, t.project.id, key, { decision: "resume", revision: 1 }),
    ).rejects.toMatchObject({ status: 409, code: "breakdown_not_pending" });
    expect(t.children(issue.id)).toHaveLength(0);
  });

  it("makes the parent an epic whose children enter the lifecycle scheduler", async () => {
    t = createBreakdownEnv();
    const { issue, key } = t.epic();
    await t.propose(issue.sequenceNumber);
    await decideBreakdown(t.services, t.project.id, key, { decision: "approve", revision: 1 });
    await t.services.github.trackerSync.syncProject(t.project.id);
    const schedule = t.services.trackerScheduler.schedule(t.project);
    if (!schedule) throw new Error("no schedule for an itsaplan project");
    const leaves = new Map(schedule.leaves.map((l) => [l.number, l]));
    const numberOf = (title: string) =>
      t.children(issue.id).find((c) => c.title === title)?.sequenceNumber ?? 0;
    const schema = numberOf("Schema");
    const api = numberOf("API");
    // The parent is an epic, not a leaf; the children are leaves, filed in the backlog (rule a).
    expect(leaves.has(issue.sequenceNumber)).toBe(false);
    expect(leaves.get(schema)?.reasons.map((r) => r.code)).toEqual(["backlog"]);
    const epic = t.services.github.data
      .issues(t.project.id, "all", 100)
      .find((i) => i.number === issue.sequenceNumber);
    expect(epic?.childCount).toBe(2);

    // Moved to todo, both children are scheduled leaves and Schema (no blockers) is eligible.
    // API's wait on Schema isn't asserted here: the fake stores a `blocked_by` link as written,
    // where itsaplan reads it back as an inward `blocks` (CDEN-254); the link itself is checked
    // in the resume tests above.
    for (const n of [schema, api]) {
      const child = t.fake.byNumber(n);
      if (child) t.fake.touch(child.id, (c) => (c.columnId = t.fake.column("unstarted")));
    }
    await t.services.github.trackerSync.syncProject(t.project.id);
    const after = t.services.trackerScheduler.schedule(t.project);
    const now = new Map((after?.leaves ?? []).map((l) => [l.number, l]));
    expect(now.get(schema)?.eligible).toBe(true);
    expect(now.has(api)).toBe(true);
    expect(now.get(api)?.reasons.map((r) => r.code)).not.toContain("backlog");
  });
});

describe("plan_epic checks each child's cycle (CDEN-189)", () => {
  let t: BreakdownEnv;
  afterEach(() => t.close());

  it("refuses a cycle the project doesn't have, before storing anything", async () => {
    t = createBreakdownEnv();
    const cycle = t.fake.addCycle("Cycle 1", "2026-12-01", "2026-12-14");
    const { issue, key } = t.epic();
    const out = await t.planEpic(issue.sequenceNumber, [
      { title: "Schema", body: "", phase: String(cycle) },
      { title: "API", body: "", phase: "999" },
    ]);
    expect(out.isError).toBe(true);
    expect(out.text).toContain('child 1 ("API") names cycle 999');
    expect(out.text).toContain(`${cycle} (Cycle 1)`);
    expect(breakdownRevisions(t.services.db, t.project.id, key)).toHaveLength(0);

    const ok = await t.propose(issue.sequenceNumber, [
      { title: "Schema", body: "", phase: String(cycle) },
    ]);
    expect(ok.revision).toBe(1);
  });
});
