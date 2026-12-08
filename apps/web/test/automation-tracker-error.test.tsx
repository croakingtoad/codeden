import type { TrackerCapabilities } from "@codeden/contracts";
import { fireEvent, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { blankDraft, toCreateRequest } from "@/components/automations/draft";
import { TRACKER_LOAD_ERROR } from "@/components/automations/lifecycle-triggers";
import type { CodeDenClient } from "@/lib/api";
import { createMockClient } from "@/lib/api/mock";
import { AutomationPage } from "@/routes/automation";
import { NewAutomationPage } from "@/routes/automation-new";
import { renderWithClient } from "./utils";

// CDEN-232: when the tracker request fails, the editor says so instead of reading the missing
// flags as "supports no lifecycle events" and marking a saved trigger unavailable.

const toast = vi.hoisted(() =>
  Object.assign(vi.fn(), { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() }),
);
vi.mock("sonner", () => ({ toast }));

const PROJECT = "p-storefront";
const UNAVAILABLE = /Not available on this project's tracker/;

const ITSAPLAN_CAPS: TrackerCapabilities = {
  labels: true,
  createLabels: true,
  stateReasons: true,
  issueTypes: true,
  hierarchy: 8,
  phases: true,
  dependencies: true,
  checklists: true,
  priority: true,
  conditionalPolling: true,
  nativePrLinking: false,
  runnerClaim: false,
  statusColumns: true,
  relations: true,
  documents: true,
};

/** The project's tracker request fails with `message`, or answers with itsaplan's flags. */
function trackerAnswers(client: CodeDenClient, outcome: { fail: string } | "itsaplan") {
  const real = client.projectTrackers.get.bind(client.projectTrackers);
  const get = vi.spyOn(client.projectTrackers, "get");
  if (outcome === "itsaplan") {
    get.mockImplementation(async (id) => {
      const settings = await real(id);
      return { ...settings, capabilities: ITSAPLAN_CAPS };
    });
  } else {
    get.mockRejectedValue(new Error(outcome.fail));
  }
  return get;
}

/** A saved automation of the project triggered when an issue changes status. */
async function savedStatusTrigger(client: CodeDenClient) {
  const blank = blankDraft("auto");
  const draft = {
    ...blank,
    name: "Status watcher",
    action: { ...blank.action, prompt: "Note the new status on the issue." },
    target: "project" as const,
    trigger: { type: "event" as const, event: "issue.status_changed" as const },
  };
  const { automation } = await client.automations.create(toCreateRequest(draft, PROJECT, false));
  return automation.id;
}

describe("the automation editor when the tracker request fails (CDEN-232)", () => {
  it("edit: shows the load error and no unavailable verdict on a saved status trigger", async () => {
    const client = createMockClient();
    const id = await savedStatusTrigger(client);
    const get = trackerAnswers(client, { fail: "Server error (502)" });
    renderWithClient(<AutomationPage projectId={PROJECT} automationId={id} />, client, {
      withRouter: true,
    });

    const alert = await screen.findByTestId("tracker-load-error");
    expect(alert.textContent).toContain(TRACKER_LOAD_ERROR);
    expect(alert.textContent).toContain("Server error (502)");
    expect(screen.queryByText(UNAVAILABLE)).toBeNull();
    expect(screen.queryByTestId("event-unavailable")).toBeNull();

    // Retry asks again; once it answers, the editor shows the trigger as available.
    get.mockRestore();
    trackerAnswers(client, "itsaplan");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect((await screen.findByRole("combobox", { name: "Event" })).textContent).toContain(
      "When an issue changes status",
    );
    expect(screen.queryByTestId("tracker-load-error")).toBeNull();
    expect(screen.queryByTestId("event-unavailable")).toBeNull();
  });

  it("edit: with the tracker's flags, the normal verdicts show", async () => {
    const client = createMockClient();
    const id = await savedStatusTrigger(client);
    trackerAnswers(client, "itsaplan");
    renderWithClient(<AutomationPage projectId={PROJECT} automationId={id} />, client, {
      withRouter: true,
    });
    expect((await screen.findByRole("combobox", { name: "Event" })).textContent).toContain(
      "When an issue changes status",
    );
    expect(screen.queryByTestId("event-unavailable")).toBeNull();
    expect(screen.queryByTestId("tracker-load-error")).toBeNull();
  });

  it("edit: a tracker without status columns still marks the saved trigger unavailable", async () => {
    const client = createMockClient();
    const id = await savedStatusTrigger(client);
    // The mock's storefront project tracks issues on GitHub: no status columns.
    renderWithClient(<AutomationPage projectId={PROJECT} automationId={id} />, client, {
      withRouter: true,
    });
    expect((await screen.findByTestId("event-unavailable")).textContent).toMatch(UNAVAILABLE);
    expect(screen.queryByTestId("tracker-load-error")).toBeNull();
  });

  it("new: shows the load error in place of the form, and won't save", async () => {
    const client = createMockClient();
    trackerAnswers(client, { fail: "Network error" });
    renderWithClient(<NewAutomationPage projectId={PROJECT} />, client, { withRouter: true });

    const alert = await screen.findByTestId("tracker-load-error");
    expect(alert.textContent).toContain(TRACKER_LOAD_ERROR);
    expect(screen.queryByRole("combobox", { name: "Event" })).toBeNull();
    expect(screen.queryByText(UNAVAILABLE)).toBeNull();
    expect(screen.getByRole("button", { name: /^Save$/ })).toHaveProperty("disabled", true);
  });

  it("new: with the tracker's flags, the form shows", async () => {
    const client = createMockClient();
    trackerAnswers(client, "itsaplan");
    renderWithClient(<NewAutomationPage projectId={PROJECT} />, client, { withRouter: true });
    await waitFor(() => expect(screen.getByTestId("schedule-summary")).toBeTruthy());
    expect(screen.queryByTestId("tracker-load-error")).toBeNull();
  });
});
