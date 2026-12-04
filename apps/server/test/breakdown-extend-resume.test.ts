import { BreakdownProposal } from "@codeden/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ServiceError } from "../src/services/errors";
import {
  decideBreakdown,
  resumeInterruptedApprovals,
  routeProposal,
} from "../src/services/trackers/breakdown-approval";
import { breakdownRevisions, decideRevision } from "../src/services/trackers/breakdowns";
import { type BreakdownEnv, createBreakdownEnv } from "./support/breakdown-env";

/**
 * CDEN-67 x CDEN-250: resuming meets extensions. A child's mark carries its revision, so a resumed
 * extension finds only its own children and creates exactly the missing ones (the original's
 * children share its positions); extend is refused while an approved revision can still be
 * resumed; and an older revision's apply never closes the card of a waiting extension.
 */

const MORE = [
  { title: "Ext A", body: "First added.", checklist: [], blockedBy: [] },
  { title: "Ext B", body: "", checklist: [], blockedBy: [0] },
];

describe("resuming an extended breakdown (CDEN-67 x CDEN-250)", () => {
  let t: BreakdownEnv;
  afterEach(() => t.close());

  const revisionsOf = (key: string) => breakdownRevisions(t.services.db, t.project.id, key);
  const keyOf = (id: number) => `${t.fake.projectKey}-${t.fake.issues.get(id)?.sequenceNumber}`;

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

  /** Approve revision 1 (2 children), extend by 2, approve that; it stops after Ext A. */
  async function extensionStoppedAfterOne() {
    const { issue, key } = t.epic();
    await t.propose(issue.sequenceNumber);
    await decideBreakdown(t.services, t.project.id, key, { decision: "approve", revision: 1 });
    const ext = await t.planEpic(issue.sequenceNumber, MORE, true);
    expect(ext.isError).toBeFalsy();
    failChild(2);
    await expect(
      decideBreakdown(t.services, t.project.id, key, { decision: "approve", revision: 2 }),
    ).rejects.toBeInstanceOf(ServiceError);
    vi.restoreAllMocks();
    expect(t.children(issue.id).map((c) => c.title)).toEqual(["Schema", "API", "Ext A"]);
    const original = revisionsOf(key)[0]?.decision?.createdKeys ?? [];
    expect(original).toHaveLength(2);
    return { issue, key, original };
  }

  /** The extension's stored keys are its own children's, never the original's. */
  function expectExtensionDone(issueId: number, key: string, original: string[]) {
    const children = t.children(issueId);
    expect(children.map((c) => c.title).sort()).toEqual(["API", "Ext A", "Ext B", "Schema"]);
    const extKeys = children.filter((c) => c.title.startsWith("Ext")).map((c) => keyOf(c.id));
    const [rev1, rev2] = revisionsOf(key);
    expect(rev1?.decision?.createdKeys).toEqual(original);
    expect(rev2?.decision?.createdKeys?.slice().sort()).toEqual(extKeys.sort());
    expect(rev2?.decision?.applyError).toBeUndefined();
    expect(t.card(key)?.status).toBe("resolved");
  }

  it("resumes an extension from the card: creates only its missing child", async () => {
    t = createBreakdownEnv();
    const { issue, key, original } = await extensionStoppedAfterOne();
    const create = vi.spyOn(t.tracker, "createIssue");
    await decideBreakdown(t.services, t.project.id, key, { decision: "resume", revision: 2 });
    expect(create.mock.calls.map((c) => c[1].title)).toEqual(["Ext B"]);
    expectExtensionDone(issue.id, key, original);
  });

  it("resumes an extension a restart cut short, at startup", async () => {
    t = createBreakdownEnv();
    const { issue, key, original } = await extensionStoppedAfterOne();
    // What a restart leaves: the approval recorded before the first child, nothing after it.
    const ext = revisionsOf(key)[1];
    if (!ext?.decision) throw new Error("no decision");
    decideRevision(t.services.store, ext, { ...ext.decision, createdKeys: [], applyError: null });
    const create = vi.spyOn(t.tracker, "createIssue");
    await resumeInterruptedApprovals(t.services);
    expect(create.mock.calls.map((c) => c[1].title)).toEqual(["Ext B"]);
    expectExtensionDone(issue.id, key, original);
    await resumeInterruptedApprovals(t.services);
    expect(t.children(issue.id)).toHaveLength(4);
  });

  it("reads a mark without a revision as revision 1's", async () => {
    t = createBreakdownEnv();
    const { issue, key } = t.epic();
    await t.propose(issue.sequenceNumber);
    failChild(2);
    await expect(
      decideBreakdown(t.services, t.project.id, key, { decision: "approve", revision: 1 }),
    ).rejects.toBeInstanceOf(ServiceError);
    vi.restoreAllMocks();
    // Schema was created before marks carried a revision.
    const [schema] = t.children(issue.id);
    if (!schema) throw new Error("no child");
    schema.description = `Add the table.\n\n<!-- codeden:breakdown ${key}#1 -->`;
    schema.title = "Schema (renamed)";
    const create = vi.spyOn(t.tracker, "createIssue");
    await decideBreakdown(t.services, t.project.id, key, { decision: "resume", revision: 1 });
    expect(create.mock.calls.map((c) => c[1].title)).toEqual(["API"]);
    expect(t.children(issue.id)).toHaveLength(2);
  });

  it("refuses extend while an approved revision can still be resumed", async () => {
    t = createBreakdownEnv();
    const { issue, key } = t.epic();
    await t.propose(issue.sequenceNumber);
    failChild(2);
    await expect(
      decideBreakdown(t.services, t.project.id, key, { decision: "approve", revision: 1 }),
    ).rejects.toBeInstanceOf(ServiceError);
    vi.restoreAllMocks();

    const refused = await t.planEpic(issue.sequenceNumber, MORE, true);
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('resume it from its "Approval stopped part way" inbox card');
    expect(revisionsOf(key)).toHaveLength(1);
    expect(t.card(key)?.title).toContain("Approval stopped part way");

    // Revision 1 is still resumable from its card; then extending works.
    await decideBreakdown(t.services, t.project.id, key, { decision: "resume", revision: 1 });
    expect(t.children(issue.id)).toHaveLength(2);
    expect((await t.planEpic(issue.sequenceNumber, MORE, true)).isError).toBeFalsy();
    expect(revisionsOf(key)).toHaveLength(2);
  });

  it("refuses a further extend while the extension itself can be resumed", async () => {
    t = createBreakdownEnv();
    const { issue, key } = await extensionStoppedAfterOne();
    const refused = await t.planEpic(issue.sequenceNumber, [MORE[0]], true);
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain("Revision 2");
    expect(revisionsOf(key)).toHaveLength(2);
  });

  it("an older revision's apply leaves a waiting extension's card open", async () => {
    t = createBreakdownEnv();
    const { issue, key } = t.epic();
    await t.propose(issue.sequenceNumber);
    failChild(2);
    await expect(
      decideBreakdown(t.services, t.project.id, key, { decision: "approve", revision: 1 }),
    ).rejects.toBeInstanceOf(ServiceError);
    vi.restoreAllMocks();
    const rev1 = revisionsOf(key)[0];
    if (!rev1?.decision) throw new Error("no decision");
    // A restart cut revision 1 short, and an extension waits (stored before extend was refused).
    decideRevision(t.services.store, rev1, { ...rev1.decision, createdKeys: [], applyError: null });
    const extension = BreakdownProposal.parse({
      ...rev1,
      revision: 2,
      children: MORE,
      extendsRevision: 1,
      proposedAt: new Date().toISOString(),
    });
    t.services.store.append([
      { type: "breakdown.proposed", sessionId: null, payload: { proposal: extension } },
    ]);
    await routeProposal(t.services, t.project, extension, "Export");

    await resumeInterruptedApprovals(t.services);
    expect(t.children(issue.id)).toHaveLength(2);
    expect(t.card(key)).toMatchObject({ status: "open" });
    expect(t.card(key)?.title).toContain("Approve more children for");

    await decideBreakdown(t.services, t.project.id, key, { decision: "approve", revision: 2 });
    expect(t.children(issue.id)).toHaveLength(4);
    expect(t.card(key)?.status).toBe("resolved");
  });

  it("a dark factory's stopped apply gets a card to resume from (CDEN-264)", async () => {
    t = createBreakdownEnv();
    t.setMode("dark_factory");
    const { issue, key } = t.epic();
    failChild(2);
    const out = await t.planEpic(issue.sequenceNumber);
    expect(out.isError).toBe(true);
    vi.restoreAllMocks();
    expect(t.factoryDecisions()[0]?.body).toContain("Approved, but stopped");
    expect(t.card(key)).toMatchObject({ status: "open", kind: "breakdown_approval" });
    expect(t.card(key)?.title).toContain("Approval stopped part way");

    const refused = await t.planEpic(issue.sequenceNumber, MORE, true);
    expect(refused.isError).toBe(true);
    expect(refused.text).toContain('resume it from its "Approval stopped part way" inbox card');
    expect(revisionsOf(key)).toHaveLength(1);

    const create = vi.spyOn(t.tracker, "createIssue");
    await decideBreakdown(t.services, t.project.id, key, { decision: "resume", revision: 1 });
    expect(create.mock.calls.map((c) => c[1].title)).toEqual(["API"]);
    expect(t.children(issue.id).map((c) => c.title)).toEqual(["Schema", "API"]);
    expect(t.card(key)?.status).toBe("resolved");
    expect((await t.planEpic(issue.sequenceNumber, MORE, true)).isError).toBeFalsy();
  });

  it("a dark factory logs an extension in the card's words (CDEN-263)", async () => {
    t = createBreakdownEnv();
    t.setMode("dark_factory");
    const { issue, key } = t.epic();
    await t.propose(issue.sequenceNumber);
    expect((await t.planEpic(issue.sequenceNumber, MORE, true)).isError).toBeFalsy();
    const titles = t.services.inbox
      .list({ projectId: t.project.id })
      .map((i) => i.title)
      .filter((title) => title.startsWith("Factory decided:"));
    expect(titles).toHaveLength(2);
    expect(titles.filter((x) => x.includes("Approve the breakdown of"))).toHaveLength(1);
    expect(titles.find((x) => x.includes("Approve more children for"))).toContain(
      `${key} Export (revision 2 adds 2 to revision 1)`,
    );
  });
});
