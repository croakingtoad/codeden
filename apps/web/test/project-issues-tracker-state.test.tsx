import type { GithubIssuesResponse, Project } from "@codeden/contracts";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { toast } from "sonner";
import { describe, expect, it, vi } from "vitest";
import { ProjectIssues } from "@/components/project/project-issues";
import { ApiRequestError } from "@/lib/api/http";
import { createMockClient } from "@/lib/api/mock";
import { projects as fixtureProjects } from "@/lib/api/mock/fixtures/world";
import { availabilityView } from "@/lib/project-tracker";
import { renderWithClient } from "./utils";

// CDEN-121: the Issues tab reads the project's own tracker state from the issues response.

const storefront = fixtureProjects.find((p) => p.id === "p-storefront") as Project;
const notes = fixtureProjects.find((p) => p.id === "p-notes") as Project;
const itsaplan = {
  kind: "itsaplan" as const,
  baseUrl: "https://plan.example.com/api",
  projectKey: "OPS",
  projectRef: "ops.OPS",
} as unknown as Project["tracker"];
const localItsaplan = { ...notes, tracker: itsaplan } as Project;

/** The mock client, with the local `p-notes` switched to an itsaplan tracker. */
async function clientWithLocalItsaplan() {
  const client = createMockClient();
  const { project } = await client.projectTrackers.set("p-notes", {
    tracker: { kind: "itsaplan", projectKey: "OPS" },
    confirmReset: true,
  });
  return { client, project };
}

const unavailableResponse: GithubIssuesResponse = {
  connection: {
    connected: false,
    source: null,
    login: null,
    message: "Connect itsaplan in Settings",
  },
  sync: null,
  issues: [],
  availability: {
    state: "unavailable",
    reason: "itsaplan_not_connected",
    message: "Connect itsaplan in Settings",
  },
};

describe("the Issues tab follows the project's tracker (CDEN-121)", () => {
  it("syncs a local itsaplan project now and shows its own sync line", async () => {
    const { client, project } = await clientWithLocalItsaplan();
    const sync = vi.spyOn(client.github, "sync");
    renderWithClient(<ProjectIssues project={project} />, client, { withRouter: true });

    const line = await screen.findByTestId("sync-line");
    expect(line.textContent).toBe("Not synced yet");
    fireEvent.click(screen.getByRole("button", { name: /Sync/ }));
    await waitFor(() => expect(screen.getByTestId("sync-line").textContent).toMatch(/^Synced /));
    expect(sync).toHaveBeenCalledWith("p-notes");
    expect(screen.queryByTestId("github-unavailable")).toBeNull();
  });

  it("says why an itsaplan tracker isn't ready, never GitHub's sign-in", async () => {
    const client = createMockClient();
    client.github.issues = async () => unavailableResponse;
    renderWithClient(<ProjectIssues project={localItsaplan} />, client, { withRouter: true });

    const notice = await screen.findByRole("alert");
    expect(notice.dataset.errorCode).toBe("itsaplan_not_connected");
    expect(within(notice).getByText("itsaplan is not connected")).toBeTruthy();
    expect(screen.queryByTestId("github-unavailable")).toBeNull();
    // Still syncable, and its list still says what it has.
    expect(screen.getByRole("button", { name: /Sync/ })).toBeTruthy();
    expect(screen.getByText("No issues.")).toBeTruthy();
  });

  it("shows a failed Sync now with its reason instead of swallowing it", async () => {
    const client = createMockClient();
    client.github.issues = async () => ({
      ...unavailableResponse,
      availability: { state: "ready" },
      connection: { connected: true, source: null, login: null, message: null },
    });
    client.github.sync = async () => {
      throw new ApiRequestError(409, "itsaplan_not_connected", "itsaplan is not connected");
    };
    renderWithClient(<ProjectIssues project={localItsaplan} />, client, { withRouter: true });

    fireEvent.click(await screen.findByRole("button", { name: /Sync/ }));
    const notice = await screen.findByRole("alert");
    expect(within(notice).getByText("Sync failed: itsaplan is not connected")).toBeTruthy();
  });

  it("keeps a GitHub project's failed Sync now a toast, as before (CDEN-148)", async () => {
    const error = vi.spyOn(toast, "error").mockImplementation(() => "t");
    const client = createMockClient();
    client.github.sync = async () => {
      throw new ApiRequestError(
        409,
        "github_not_connected",
        "GitHub isn't connected: run gh auth login",
      );
    };
    renderWithClient(<ProjectIssues project={storefront} />, client, { withRouter: true });

    fireEvent.click(await screen.findByRole("button", { name: /Sync/ }));
    await waitFor(() =>
      expect(error).toHaveBeenCalledWith("Sync failed", {
        description: "GitHub isn't connected: run gh auth login",
      }),
    );
    // No inline notice, and never the itsaplan describer's "Something went wrong".
    expect(screen.queryByRole("alert")).toBeNull();
    expect(screen.queryByText(/Something went wrong/)).toBeNull();
    error.mockRestore();
  });

  it("keeps an itsaplan reason on an itsaplan project's failed Sync now", async () => {
    const error = vi.spyOn(toast, "error").mockImplementation(() => "t");
    const client = createMockClient();
    client.github.sync = async () => {
      throw new ApiRequestError(409, "itsaplan_unauthorized", "itsaplan rejected the key");
    };
    renderWithClient(<ProjectIssues project={localItsaplan} />, client, { withRouter: true });

    fireEvent.click(await screen.findByRole("button", { name: /Sync/ }));
    const notice = await screen.findByRole("alert");
    expect(notice.dataset.errorCode).toBe("itsaplan_unauthorized");
    expect(within(notice).getByText("Sync failed: Saved itsaplan key rejected")).toBeTruthy();
    error.mockRestore();
  });

  it("keeps a GitHub project's banner when gh is signed out", async () => {
    const client = createMockClient();
    client.github.issues = async () => ({
      connection: { connected: false, source: null, login: null, message: "Run gh auth login" },
      sync: null,
      issues: [],
      availability: { state: "ready" },
    });
    renderWithClient(<ProjectIssues project={storefront} />, client, { withRouter: true });

    expect(await screen.findByTestId("github-unavailable")).toBeTruthy();
  });

  it("titles an itsaplan answer CodeDen can't read", () => {
    const view = availabilityView({
      state: "unavailable",
      reason: "itsaplan_unreadable",
      message: "itsaplan's project list couldn't be read",
    });
    expect(view.notice?.title).toBe("itsaplan's answer couldn't be read");
  });
});
