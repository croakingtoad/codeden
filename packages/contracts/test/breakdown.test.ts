import { describe, expect, it } from "vitest";
import { BreakdownChildren, BreakdownProposal, EventEnvelope } from "../src";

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
};

describe("breakdown proposals (FR-L7)", () => {
  it("round-trips a proposal and its event", () => {
    expect(BreakdownProposal.parse(proposal)).toEqual(proposal);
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
});
