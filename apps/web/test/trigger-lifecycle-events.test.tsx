import type {
  AutomationEventName,
  AutomationTrigger,
  Project,
  TrackerCapabilities,
} from "@codeden/contracts";
import { fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { AutomationForm } from "@/components/automations/automation-form";
import { type AutomationDraft, blankDraft } from "@/components/automations/draft";
import {
  eventAvailability,
  lifecycleCapabilities,
} from "@/components/automations/lifecycle-triggers";
import { renderWithClient } from "./utils";

// CDEN-164: the three lifecycle triggers are offered only where the project's tracker can fire
// them (FR-S2, NFR-3).

// CDEN-185: the flags come from the server (`projectTrackers.get`), as each adapter declares them.
const itsaplan: Project["tracker"] = {
  kind: "itsaplan",
  baseUrl: "https://plan.example.com/api",
  projectKey: "OPS",
  identity: { itsaplanUserId: "u-1", username: "codeden", actsAs: "pm" },
  missingLabels: "create",
};
const github: Project["tracker"] = { kind: "github" };
const BASE: TrackerCapabilities = {
  labels: true,
  createLabels: true,
  stateReasons: true,
  issueTypes: false,
  hierarchy: 0,
  phases: false,
  dependencies: false,
  checklists: false,
  priority: false,
  conditionalPolling: true,
  nativePrLinking: true,
  runnerClaim: false,
};
const githubCaps: TrackerCapabilities = { ...BASE, issuesOnCodeHost: true };
const itsaplanCaps: TrackerCapabilities = {
  ...BASE,
  issueTypes: true,
  hierarchy: 8,
  phases: true,
  dependencies: true,
  checklists: true,
  priority: true,
  nativePrLinking: false,
  statusColumns: true,
  relations: true,
  documents: true,
};
const CAPS = new Map<Project["tracker"], TrackerCapabilities>([
  [github, githubCaps],
  [itsaplan, itsaplanCaps],
]);

const LIFECYCLE = [
  "When an issue changes status",
  "When an issue's last blocker closes",
  "When an issue's last open subtask closes",
];
/** The event list before CDEN-40, in its order. */
const BEFORE_CDEN_40 = [
  "When a session finishes its work",
  "When a session fails",
  "When a session is waiting on you",
  "When a pull request is opened",
  "When a pull request is merged",
  "When a pull request's checks fail",
  "When a review is requested on a pull request",
  "When an issue is opened",
  "When an issue is labelled",
  "When someone comments on an issue",
];

function draftFor(event: AutomationEventName, target: AutomationDraft["target"]): AutomationDraft {
  const trigger: AutomationTrigger = { type: "event", event };
  return { ...blankDraft("auto"), name: "React", target, trigger };
}

function renderForm(tracker: Project["tracker"], draft: AutomationDraft) {
  renderWithClient(
    <AutomationForm
      draft={draft}
      onChange={vi.fn()}
      projectTimezone="UTC"
      defaultAutonomy="auto"
      docKey="test"
      defaultWorkKey="automation:<name>"
      projectTracker={tracker}
      trackerCapabilities={CAPS.get(tracker) ?? null}
    />,
  );
}

async function openEvents() {
  fireEvent.keyDown(screen.getByRole("combobox", { name: "Event" }), { key: "Enter" });
  await screen.findAllByRole("option");
  return screen.getAllByRole("option");
}

const names = (options: HTMLElement[]) => options.map((o) => o.textContent);

describe("lifecycle trigger availability (CDEN-164)", () => {
  it("follows each event's capability, and lists them all for all projects", () => {
    const none = lifecycleCapabilities(githubCaps);
    const all = lifecycleCapabilities(itsaplanCaps);
    expect(lifecycleCapabilities(null)).toEqual(none);
    for (const e of [
      "issue.status_changed",
      "issue.unblocked",
      "issue.children_completed",
    ] as const) {
      expect(eventAvailability(e, "project", none)).toBe("unavailable");
      expect(eventAvailability(e, "project", all)).toBe("available");
      expect(eventAvailability(e, "all_projects", none)).toBe("where_supported");
    }
    expect(eventAvailability("issue.unblocked", "project", { ...none, dependencies: true })).toBe(
      "available",
    );
    expect(eventAvailability("issue.opened", "project", none)).toBe("available");
  });
});

describe("the trigger editor's lifecycle events (CDEN-164)", () => {
  it("offers a GitHub project exactly the events it had before CDEN-40", async () => {
    renderForm(github, draftFor("issue.opened", "project"));
    expect(names(await openEvents())).toEqual(BEFORE_CDEN_40);
    expect(screen.queryByText(/itsaplan today/)).toBeNull();
  });

  it("offers an itsaplan project every event, lifecycle ones included, with no note", async () => {
    renderForm(itsaplan, draftFor("issue.status_changed", "project"));
    expect(screen.queryByTestId("event-where-supported")).toBeNull();
    expect(screen.queryByTestId("event-unavailable")).toBeNull();
    expect(names(await openEvents())).toEqual([...BEFORE_CDEN_40, ...LIFECYCLE]);
  });

  it("keeps a saved lifecycle trigger visible on a GitHub project, marked not available", async () => {
    renderForm(github, draftFor("issue.unblocked", "project"));
    expect(screen.getByRole("combobox", { name: "Event" }).textContent).toContain(
      "When an issue's last blocker closes",
    );
    expect(screen.getByTestId("event-unavailable").textContent).toMatch(
      /Not available on this project's tracker/,
    );
    const options = await openEvents();
    const saved = options.find((o) => o.textContent?.startsWith("When an issue's last blocker"));
    expect(saved?.getAttribute("aria-disabled")).toBe("true");
    expect(saved?.textContent).toMatch(/not available here/);
    // The other two are still not offered.
    expect(names(options).filter((n) => n?.includes("status") || n?.includes("subtask"))).toEqual(
      [],
    );
  });

  it("lists the lifecycle events for all projects, under a note that names where they fire", async () => {
    renderForm(github, draftFor("issue.children_completed", "all_projects"));
    expect(screen.getByTestId("event-where-supported").textContent).toMatch(/itsaplan today/);
    expect(names(await openEvents())).toEqual([...BEFORE_CDEN_40, ...LIFECYCLE]);
    expect(screen.getAllByText(/whose tracker has statuses, blockers and subtasks/)).toHaveLength(
      2,
    );
  });
});
