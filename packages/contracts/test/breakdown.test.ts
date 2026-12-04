import { describe, expect, it } from "vitest";
import {
  BreakdownChildren,
  BreakdownDecisionRequest,
  BreakdownProposal,
  BreakdownResponse,
  EventEnvelope,
  InboxItemKind,
  inboxWaitsOnYou,
} from "../src";

const proposal = {
  projectId: "p1",
  issueKey: "CDEN-12",
  issueNumber: 12,
  revision: 2,
  children: [
    { title: "Schema", body: "", checklist: ["additive"], type: "task", phase: "7", blockedBy: [] },
    { title: "API", body: "", checklist: [], type: null, phase: null, blockedBy: [0] },
  ],
  proposedAt: "2026-12-03T10:00:00.000Z",
  extendsRevision: null,
};

describe("breakdown proposals (FR-L7)", () => {
  it("round-trips a proposal and its event", () => {
    expect(BreakdownProposal.parse(proposal)).toEqual(proposal);
    // Proposals logged before extensions existed (CDEN-250) replay as the breakdown itself.
    const { extendsRevision: _, ...older } = proposal;
    expect(BreakdownProposal.parse(older).extendsRevision).toBeNull();
    const event = { seq: 1, sessionId: null, ts: proposal.proposedAt };
    const parsed = EventEnvelope.parse({
      ...event,
      type: "breakdown.proposed",
      payload: { proposal },
    });
    expect(parsed.payload).toEqual({ proposal });
  });

  it("fills a child's defaults", () => {
    expect(BreakdownChildren.parse([{ title: "A", body: "" }])).toEqual([
      { title: "A", body: "", checklist: [], type: null, phase: null, blockedBy: [] },
    ]);
  });

  it("refuses a child that waits for itself or a later sibling", () => {
    expect(BreakdownChildren.safeParse([{ title: "A", body: "", blockedBy: [0] }]).success).toBe(
      false,
    );
    expect(
      BreakdownChildren.safeParse([
        { title: "A", body: "", blockedBy: [1] },
        { title: "B", body: "" },
      ]).success,
    ).toBe(false);
  });

  it("round-trips a decision event, a decision request and a response (FR-L8)", () => {
    const decision = {
      state: "approved",
      by: "user",
      at: "2026-12-03T11:00:00.000Z",
      feedback: null,
      createdKeys: ["CDEN-13", "CDEN-14"],
    };
    const payload = { projectId: "p1", issueKey: "CDEN-12", revision: 2, decision };
    const parsed = EventEnvelope.parse({
      seq: 2,
      sessionId: null,
      ts: decision.at,
      type: "breakdown.decided",
      payload,
    });
    expect(parsed.payload).toEqual(payload);
    const response = {
      issueKey: "CDEN-12",
      revisions: [{ ...proposal, decision, superseded: false }],
      applying: true,
    };
    expect(BreakdownResponse.parse(response)).toEqual(response);
    // An older server's answer, without the flag, reads as not applying.
    expect(BreakdownResponse.parse({ ...response, applying: undefined }).applying).toBe(false);
    for (const req of [
      { decision: "approve", revision: 2 },
      { decision: "request_changes", revision: 2, feedback: "Split it." },
      { decision: "edit_in_tracker", revision: 2 },
      { decision: "edited", revision: 2 },
      { decision: "resume", revision: 2 },
    ]) {
      expect(BreakdownDecisionRequest.parse(req)).toEqual(req);
    }
    expect(
      BreakdownDecisionRequest.safeParse({
        decision: "request_changes",
        revision: 2,
        feedback: " ",
      }).success,
    ).toBe(false);
  });

  it("round-trips an approval that stopped part way, with the tracker's error (CDEN-246)", () => {
    const decision = {
      state: "approved",
      by: "factory",
      at: "2026-12-03T11:00:00.000Z",
      feedback: null,
      createdKeys: ["CDEN-13"],
      applyError: "itsaplan answered 503",
    };
    const payload = { projectId: "p1", issueKey: "CDEN-12", revision: 2, decision };
    const parsed = EventEnvelope.parse({
      seq: 3,
      sessionId: null,
      ts: decision.at,
      type: "breakdown.decided",
      payload,
    });
    expect(parsed.payload).toEqual(payload);
  });

  it("has an inbox kind that waits on the user", () => {
    expect(InboxItemKind.parse("breakdown_approval")).toBe("breakdown_approval");
    expect(
      inboxWaitsOnYou({ kind: "breakdown_approval", priority: "normal", notify: "needs_you" }),
    ).toBe(true);
  });
});
