import type { AutomationTrigger, Project } from "@codeden/contracts";
import { fireEvent, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  authorsBareFor,
  authorsHelp,
  invalidAuthors,
} from "@/components/automations/authors-filter";
import { AutomationForm } from "@/components/automations/automation-form";
import { type AutomationDraft, blankDraft, draftProblems } from "@/components/automations/draft";
import { renderWithClient } from "./utils";

// CDEN-37 (UI): the trigger's authors filter follows the project's tracker.

const itsaplan = { kind: "itsaplan", projectKey: "OPS" } as unknown as Project["tracker"];

function issueDraft(authors?: string[]): AutomationDraft {
  const trigger: AutomationTrigger = {
    type: "event",
    event: "issue.opened",
    ...(authors ? { filter: { authors } } : {}),
  };
  return { ...blankDraft("auto"), name: "Triage new issues", trigger };
}

function Harness({
  tracker,
  initial,
  onDraft,
}: {
  tracker: Project["tracker"];
  initial: AutomationDraft;
  onDraft: (d: AutomationDraft) => void;
}) {
  const [draft, setDraft] = useState(initial);
  return (
    <AutomationForm
      draft={draft}
      onChange={(d) => {
        setDraft(d);
        onDraft(d);
      }}
      projectTimezone="UTC"
      defaultAutonomy="auto"
      docKey="test"
      defaultWorkKey="automation:<name>"
      projectTracker={tracker}
    />
  );
}

const authorsInput = () => screen.getByLabelText("Filter: authors") as HTMLInputElement;

describe("the trigger editor's authors filter (CDEN-37)", () => {
  it("keeps a GitHub project's help and placeholder as before", () => {
    renderWithClient(
      <Harness tracker={{ kind: "github" }} initial={issueDraft()} onDraft={vi.fn()} />,
    );
    expect(screen.getByText("Only for these GitHub users.")).toBeTruthy();
    expect(authorsInput().placeholder).toBe("Any (comma-separated)");
  });

  it("keeps qualified entries on an itsaplan project and names its tracker", () => {
    const onDraft = vi.fn();
    renderWithClient(<Harness tracker={itsaplan} initial={issueDraft()} onDraft={onDraft} />);
    expect(
      screen.getByText(/A bare name is an itsaplan username; github:octocat is a GitHub login\./),
    ).toBeTruthy();
    expect(authorsInput().placeholder).toBe("Any, e.g. qwenny, github:octocat");

    fireEvent.blur(authorsInput(), { target: { value: "qwenny, github:octocat, itsaplan:maya" } });
    expect(onDraft.mock.lastCall?.[0].trigger.filter).toEqual({
      authors: ["qwenny", "github:octocat", "itsaplan:maya"],
    });
    expect(screen.queryByTestId("authors-filter-error")).toBeNull();
  });

  it("shows entries that aren't logins instead of dropping them, and blocks saving", () => {
    const onDraft = vi.fn();
    renderWithClient(
      <Harness tracker={{ kind: "github" }} initial={issueDraft()} onDraft={onDraft} />,
    );
    fireEvent.blur(authorsInput(), { target: { value: "octocat, not a login, gitlab:x" } });
    const draft: AutomationDraft = onDraft.mock.lastCall?.[0];
    // Kept in the draft, as typed: nothing is dropped silently.
    expect(draft.trigger.type === "event" && draft.trigger.filter?.authors).toEqual([
      "octocat",
      "not a login",
      "gitlab:x",
    ]);
    expect(screen.getByTestId("authors-filter-error").textContent).toBe(
      "Not a login: not a login, gitlab:x. Write octocat, github:octocat or itsaplan:qwenny.",
    );
    expect(authorsInput().getAttribute("aria-invalid")).toBe("true");
    expect(draftProblems(draft, "UTC", "github")).toContain("Fix the authors filter.");
  });

  it("reads a bare entry on the project's tracker, or on each project's for all projects", () => {
    expect(authorsBareFor("project", null)).toBe("github");
    expect(authorsBareFor("project", itsaplan)).toBe("itsaplan");
    expect(authorsBareFor("all_projects", { kind: "github" })).toBe("each");
    // An itsaplan username that isn't a GitHub login: fine bare on itsaplan, not on GitHub.
    expect(invalidAuthors(["maya.k"], "itsaplan")).toEqual([]);
    expect(invalidAuthors(["maya.k"], "github")).toEqual(["maya.k"]);
    expect(invalidAuthors(["maya.k", "github:maya.k"], "each")).toEqual(["github:maya.k"]);
    expect(draftProblems(issueDraft(["octocat"]), "UTC", "github")).toEqual(["Write the prompt."]);
  });

  it("says PR authors are GitHub logins on an itsaplan project", () => {
    expect(authorsHelp("itsaplan", "pr.opened")).toMatch(
      /PRs come from GitHub, so write github:octocat/,
    );
    expect(authorsHelp("github", "pr.opened")).toBe("Only for these GitHub users.");
  });
});
