import { BREAKDOWN_FEEDBACK_MAX, type BreakdownResponse, type InboxItem } from "@codeden/contracts";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { afterEach, describe, expect, it, vi } from "vitest";
import { BreakdownCard } from "@/components/inbox/breakdown-card";
import { ApiRequestError } from "@/lib/api";
import { createMockClient } from "@/lib/api/mock";
import { breakdownRevisions } from "@/lib/api/mock/fixtures/breakdowns";
import { renderWithClient } from "./utils";

/**
 * CDEN-66 (FR-L8): the inbox card of a breakdown to approve shows the latest revision's children
 * and posts the person's decision on that revision; a refused decision (409) refreshes it.
 */

const item: InboxItem = {
  id: "inbox:breakdown:p-notes:NOTES-12",
  kind: "breakdown_approval",
  status: "open",
  priority: "normal",
  notify: "needs_you",
  title: "Approve the breakdown of NOTES-12 Tags and search",
  body: "Revision 2: 3 children.",
  projectId: "p-notes",
  sessionId: null,
  threadId: null,
  itemId: null,
  requestId: null,
  issue: {
    number: 12,
    key: "NOTES-12",
    url: "https://plan.example.com/notes/issues/NOTES-12",
    tracker: "itsaplan",
  },
  pr: null,
  automationRunId: null,
  createdAt: "2026-12-03T10:00:00.000Z",
  updatedAt: "2026-12-03T10:30:00.000Z",
  resolvedAt: null,
  resolution: null,
};

const at = "2026-12-03T11:00:00.000Z";
type Revisions = BreakdownResponse["revisions"];
const response = (patch: (r: Revisions) => void = () => {}): BreakdownResponse => {
  const revisions = structuredClone(breakdownRevisions);
  patch(revisions);
  return { issueKey: "NOTES-12", revisions, applying: false };
};
/** The latest revision of the fixture with a decision on it. */
const decided = (decision: NonNullable<Revisions[number]["decision"]>) =>
  response((r) => {
    const latest = r.at(-1);
    if (latest) latest.decision = decision;
  });

function setup(get?: () => Promise<BreakdownResponse>) {
  const client = createMockClient();
  const decide = vi.spyOn(client.breakdowns, "decide");
  if (get) client.breakdowns.get = vi.fn(get);
  const view = renderWithClient(<BreakdownCard item={item} />, client);
  return { ...view, client, decide };
}

const text = (el: HTMLElement | undefined) => el?.textContent ?? "";
const button = (name: RegExp) => screen.getByRole("button", { name }) as HTMLButtonElement;
const findButton = async (name: RegExp) =>
  (await screen.findByRole("button", { name })) as HTMLButtonElement;

afterEach(() => vi.restoreAllMocks());

describe("the breakdown card", () => {
  it("shows the latest revision's children with their phase, checklist and blockers", async () => {
    setup();
    expect(text(await screen.findByTestId("breakdown-revision"))).toBe("Revision 2 · 3 children");
    const children = screen.getAllByTestId("breakdown-child");
    expect(children).toHaveLength(3);
    expect(text(children[0])).toContain("Store notes as Markdown files with front matter");
    expect(text(children[0])).toContain("Phase Foundation");
    expect(text(children[0])).toContain("Migrate the existing JSON store");
    expect(text(children[2])).toContain("Waits for 1, 2");
    expect(text(children[2])).toContain("Phase Search");
    // What the person asked of the revision before.
    expect(text(screen.getByTestId("breakdown-earlier-feedback"))).toContain(
      "Split tag filtering out of search",
    );
    const card = screen.getByTestId("breakdown-card");
    expect(within(card).getByRole("button", { name: /^NOTES-12$/ })).toBeTruthy();
    expect(button(/^Approve$/).disabled).toBe(false);
    expect(button(/Ask for changes/).disabled).toBe(false);
    expect(button(/Edit in tracker first/).disabled).toBe(false);
    expect(screen.queryByRole("button", { name: /Done editing/ })).toBeNull();
  });

  it("approves the revision shown, then says what it created", async () => {
    const { decide } = setup();
    fireEvent.click(await findButton(/^Approve$/));
    await waitFor(() =>
      expect(decide).toHaveBeenCalledWith("p-notes", "NOTES-12", {
        decision: "approve",
        revision: 2,
      }),
    );
    expect(text(await screen.findByTestId("breakdown-decided"))).toContain(
      "created NOTES-13, NOTES-14, NOTES-15",
    );
    expect(screen.queryByTestId("breakdown-decision")).toBeNull();
  });

  it("asks for changes with the note, trimmed and capped at the contract's limit", async () => {
    const { decide } = setup();
    fireEvent.click(await findButton(/Ask for changes/));
    const note = screen.getByRole("textbox", { name: "What to change in the breakdown" });
    expect(note.getAttribute("maxLength")).toBe(String(BREAKDOWN_FEEDBACK_MAX));
    expect(button(/Send to the project manager/).disabled).toBe(true);
    fireEvent.change(note, { target: { value: "  Merge 2 and 3  " } });
    expect(screen.getByText(`17 / ${BREAKDOWN_FEEDBACK_MAX}`)).toBeTruthy();
    fireEvent.click(button(/Send to the project manager/));
    await waitFor(() =>
      expect(decide).toHaveBeenCalledWith("p-notes", "NOTES-12", {
        decision: "request_changes",
        revision: 2,
        feedback: "Merge 2 and 3",
      }),
    );
    expect(text(await screen.findByTestId("breakdown-decided"))).toContain(
      "the project manager revises the breakdown",
    );
  });

  it("edits in the tracker first, then offers Done editing", async () => {
    const { decide } = setup();
    fireEvent.click(await findButton(/Edit in tracker first/));
    await waitFor(() =>
      expect(decide).toHaveBeenLastCalledWith("p-notes", "NOTES-12", {
        decision: "edit_in_tracker",
        revision: 2,
      }),
    );
    expect(text(await screen.findByTestId("breakdown-editing"))).toContain(
      "Change NOTES-12 or its linked PRD",
    );
    expect(button(/^Approve$/).disabled).toBe(false);
    expect(button(/Ask for changes/).disabled).toBe(false);
    expect(screen.queryByRole("button", { name: /Edit in tracker first/ })).toBeNull();
    fireEvent.click(button(/Done editing/));
    await waitFor(() =>
      expect(decide).toHaveBeenLastCalledWith("p-notes", "NOTES-12", {
        decision: "edited",
        revision: 2,
      }),
    );
    expect(text(await screen.findByTestId("breakdown-decided"))).toContain("Edited in the tracker");
  });

  it("shows Approve, Ask for changes and Done editing on a revision being edited", async () => {
    setup(async () =>
      decided({ state: "editing", by: "user", at, feedback: null, createdKeys: [] }),
    );
    expect(await screen.findByTestId("breakdown-editing")).toBeTruthy();
    expect(button(/^Approve$/).disabled).toBe(false);
    expect(button(/Ask for changes/).disabled).toBe(false);
    expect(button(/Done editing/).disabled).toBe(false);
    expect(screen.queryByRole("button", { name: /Edit in tracker first/ })).toBeNull();
  });

  it("shows a dark factory's approval without controls", async () => {
    setup(async () =>
      decided({
        state: "approved",
        by: "factory",
        at,
        feedback: null,
        createdKeys: ["NOTES-13", "NOTES-14", "NOTES-15"],
      }),
    );
    expect(text(await screen.findByTestId("breakdown-decided"))).toContain(
      "Approved by the dark factory",
    );
    expect(screen.queryByTestId("breakdown-decision")).toBeNull();
  });

  it("shows an approval that stopped part way: what was created, and Resume (CDEN-246, CDEN-67)", async () => {
    const { decide } = setup(async () =>
      decided({
        state: "approved",
        by: "user",
        at,
        feedback: null,
        createdKeys: ["NOTES-13"],
        applyError: "itsaplan answered 503",
      }),
    );
    const shown = text(await screen.findByTestId("breakdown-decided"));
    expect(shown).toMatch(/it created 1 of \d+ children \(NOTES-13\), then the tracker failed/);
    expect(shown).toContain("itsaplan answered 503");
    expect(shown).toContain("Resume creates them");
    expect(screen.queryByRole("button", { name: /^Approve$/ })).toBeNull();
    decide.mockResolvedValueOnce(response());
    fireEvent.click(button(/^Resume$/));
    await waitFor(() =>
      expect(decide).toHaveBeenCalledWith("p-notes", "NOTES-12", {
        decision: "resume",
        revision: 2,
      }),
    );
  });

  it("offers Resume on an approval a restart cut short (approved, keys missing, no error)", async () => {
    setup(async () =>
      decided({ state: "approved", by: "user", at, feedback: null, createdKeys: ["NOTES-13"] }),
    );
    expect(text(await screen.findByTestId("breakdown-decided"))).toContain("didn't finish");
    expect(button(/^Resume$/).disabled).toBe(false);
  });

  it("says the children are being created, without Resume, while the approval runs (CDEN-257)", async () => {
    const record = () =>
      decided({ state: "approved", by: "user", at, feedback: null, createdKeys: [] });
    const { unmount } = setup(async () => ({ ...record(), applying: true }));
    expect(text(await screen.findByTestId("breakdown-decided"))).toBe("Creating the children…");
    expect(screen.queryByRole("button", { name: /^Resume$/ })).toBeNull();
    unmount();
    // The same record once the lock is released: it stopped, and Resume is offered.
    setup(async () => record());
    expect(text(await screen.findByTestId("breakdown-decided"))).toContain(
      "CodeDen stopped while creating the children",
    );
    expect(button(/^Resume$/).disabled).toBe(false);
  });

  it("on 502 breakdown_apply_failed says the approval stopped, with the server's account", async () => {
    const error = vi.spyOn(toast, "error").mockImplementation(() => "t");
    const { client } = setup();
    const message = "The approval created 1 of 2 children (NOTES-13), then the tracker failed";
    client.breakdowns.decide = () =>
      Promise.reject(new ApiRequestError(502, "breakdown_apply_failed", message));
    fireEvent.click(await findButton(/^Approve$/));
    await waitFor(() =>
      expect(error).toHaveBeenCalledWith("The approval stopped part way", { description: message }),
    );
  });

  it("disables every action while a decision is posting", async () => {
    const { client } = setup();
    let finish: (r: BreakdownResponse) => void = () => {};
    client.breakdowns.decide = () =>
      new Promise<BreakdownResponse>((resolve) => {
        finish = resolve;
      });
    fireEvent.click(await findButton(/^Approve$/));
    expect((await findButton(/Approving…/)).disabled).toBe(true);
    expect(button(/Ask for changes/).disabled).toBe(true);
    expect(button(/Edit in tracker first/).disabled).toBe(true);
    finish(response());
    await waitFor(() => expect(button(/^Approve$/).disabled).toBe(false));
  });

  it("on 409 breakdown_changed says so and refreshes to the latest revision", async () => {
    const error = vi.spyOn(toast, "error").mockImplementation(() => "t");
    let calls = 0;
    const { client } = setup(async () => {
      calls += 1;
      if (calls === 1) return response();
      return response((r) => {
        const old = r.at(-1);
        if (!old) return;
        old.superseded = true;
        old.decision = {
          state: "changes_requested",
          by: "user",
          at,
          feedback: "Fewer children",
          createdKeys: [],
        };
        r.push({ ...old, revision: 3, decision: null, superseded: false });
      });
    });
    client.breakdowns.decide = () =>
      Promise.reject(
        new ApiRequestError(409, "breakdown_changed", "The breakdown of NOTES-12 changed"),
      );
    fireEvent.click(await findButton(/^Approve$/));
    await waitFor(() =>
      expect(error).toHaveBeenCalledWith("The breakdown changed while you were reading it", {
        description: "The card now shows the latest revision: check it, then decide again.",
      }),
    );
    await waitFor(() =>
      expect(text(screen.getByTestId("breakdown-revision"))).toContain("Revision 3"),
    );
    expect(text(screen.getByTestId("breakdown-earlier-feedback"))).toContain("Fewer children");
    expect(button(/^Approve$/).disabled).toBe(false);
  });

  it("on 409 breakdown_not_pending says the revision was decided already", async () => {
    const error = vi.spyOn(toast, "error").mockImplementation(() => "t");
    const { client } = setup();
    client.breakdowns.decide = () =>
      Promise.reject(new ApiRequestError(409, "breakdown_not_pending", "already approved"));
    fireEvent.click(await findButton(/^Approve$/));
    await waitFor(() =>
      expect(error).toHaveBeenCalledWith("This revision was already decided", {
        description: "The card now shows where the breakdown is.",
      }),
    );
  });
});
