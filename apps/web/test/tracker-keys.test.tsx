import type {
  FactoryWorkItem,
  GithubIssue,
  GithubIssuesResponse,
  Notice,
  Project,
} from "@codeden/contracts";
import { fireEvent, screen, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { IssueBadge } from "@/components/common/bits";
import { cardNumber } from "@/components/factory-view/stages";
import { ProjectPullRequests } from "@/components/github/project-pulls";
import { ProjectIssues, trackerSource } from "@/components/project/project-issues";
import { NoticeBatchCard } from "@/components/thread/cards/notice-cards";
import { createMockClient } from "@/lib/api/mock";
import { projects as fixtureProjects } from "@/lib/api/mock/fixtures/world";
import { issueBadgeKey, issueKey, issueLabel } from "@/lib/issue-key";
import { projectSearch } from "@/lib/project-pages";
import { renderWithClient } from "./utils";

/** FR-U2: tracker keys replace `#N` for issues; the project's issues and PRs are two tabs. */

const ts = "2026-12-02T10:00:00.000Z";
const storefront = fixtureProjects.find((p) => p.id === "p-storefront") as Project;
const notes = fixtureProjects.find((p) => p.id === "p-notes") as Project;
const itsaplan = {
  kind: "itsaplan" as const,
  baseUrl: "https://plan.example.com/api",
  projectKey: "CDEN",
  identity: { itsaplanUserId: "u-1", username: "codeden", actsAs: "pm" as const },
  missingLabels: "create" as const,
};
/** A local folder whose issues live in itsaplan: issues, but no pull requests. */
const localItsaplan: Project = { ...notes, tracker: itsaplan };
const githubItsaplan: Project = { ...storefront, tracker: itsaplan };

function trackerIssue(number: number, key: string, title: string): GithubIssue {
  return {
    projectId: "p-notes",
    tracker: key.startsWith("#") ? "github" : "itsaplan",
    number,
    key,
    title,
    state: "open",
    url: `https://plan.example.com/issues/${number}`,
    labels: [],
    author: "maya-k",
    body: null,
    comments: 0,
    createdAt: ts,
    updatedAt: ts,
    closedAt: null,
    sessionIds: [],
  };
}

function issuesResponse(issues: GithubIssue[], connected = true): GithubIssuesResponse {
  return {
    connection: { connected, source: null, login: null, message: connected ? null : "No gh" },
    sync: null,
    issues,
  };
}

describe("issue keys", () => {
  it("names an issue by its tracker key, and a keyless (older GitHub) link as #N", () => {
    expect(issueKey({ number: 12, key: "CDEN-12" })).toBe("CDEN-12");
    expect(issueKey({ number: 142, key: "#142" })).toBe("#142");
    expect(issueKey({ number: 142 })).toBe("#142");
    expect(issueLabel({ number: 12, key: "CDEN-12" })).toBe("Issue CDEN-12");
    // Badges never showed GitHub's '#': they still read 142.
    expect(issueBadgeKey({ number: 142, key: "#142" })).toBe("142");
    expect(issueBadgeKey({ number: 142 })).toBe("142");
    expect(issueBadgeKey({ number: 12, key: "CDEN-12" })).toBe("CDEN-12");
  });

  it("shows the key in the issue badge (session header, sidebar, session lists)", () => {
    const url = "https://github.com/hearth-co/storefront/issues/142";
    const { unmount } = renderWithClient(<IssueBadge issue={{ number: 142, url }} />);
    expect(screen.getByText("142")).toBeTruthy();
    unmount();
    renderWithClient(
      <IssueBadge issue={{ number: 12, key: "CDEN-12", tracker: "itsaplan", url }} />,
    );
    expect(screen.getByText("CDEN-12")).toBeTruthy();
    expect(screen.queryByText("12")).toBeNull();
  });

  it("labels factory cards with the issue key, and PR-only cards with the PR", () => {
    const card = (patch: Partial<FactoryWorkItem>) =>
      ({ title: "Saved addresses", issue: null, pr: null, ...patch }) as FactoryWorkItem;
    const url = "https://plan.example.com/issues/41";
    expect(cardNumber(card({ issue: { number: 41, key: "CDEN-41", url } }))).toBe("CDEN-41");
    expect(cardNumber(card({ issue: { number: 141, url } }))).toBe("#141");
    expect(
      cardNumber(card({ pr: { number: 58, url, state: "open" } as FactoryWorkItem["pr"] })),
    ).toBe("PR #58");
  });

  it("links an issue-opened notice by its key", async () => {
    const opened: Notice = {
      id: "n-issue",
      type: "issue.opened",
      projectId: "p-notes",
      target: "pm",
      sessionId: null,
      title: "New issue: Export to PDF",
      createdAt: ts,
      deliveredAt: ts,
      data: {
        issue: { number: 7, key: "CDEN-7", url: "https://plan.example.com/issues/7" },
        author: "maya-k",
        labels: ["enhancement"],
      },
    };
    renderWithClient(<NoticeBatchCard notices={[opened]} />, undefined, { withRouter: true });
    expect(await screen.findByText(/CDEN-7/)).toBeTruthy();
    expect(screen.queryByText(/#7/)).toBeNull();
  });
});

describe("project Issues and Pull requests tabs", () => {
  it("lists an itsaplan project's issues by key, with its source and its own sync", async () => {
    const client = createMockClient();
    const issues = vi.fn(async () =>
      issuesResponse([trackerIssue(12, "CDEN-12", "Export to PDF")]),
    );
    client.github.issues = issues;
    renderWithClient(<ProjectIssues project={localItsaplan} />, client, { withRouter: true });

    const list = await screen.findByTestId("project-issues");
    const row = await within(list).findByTestId("project-issue-row");
    expect(within(row).getByTestId("issue-key").textContent).toBe("CDEN-12");
    expect(within(list).getByText("itsaplan · CDEN")).toBeTruthy();
    // The response describes itsaplan (CDEN-121): no GitHub banner; a local folder can sync it.
    expect(screen.queryByTestId("github-unavailable")).toBeNull();
    expect(screen.getByTestId("sync-line").textContent).toBe("Not synced yet");
    expect(screen.getByRole("button", { name: /Sync/ })).toBeTruthy();
    expect(issues).toHaveBeenCalledWith(localItsaplan.id, "open");
  });

  it("keeps GitHub issues as #N", async () => {
    const client = createMockClient();
    client.github.issues = async () =>
      issuesResponse([trackerIssue(151, "#151", "Dark mode for the storefront")]);
    renderWithClient(<ProjectIssues project={storefront} />, client, { withRouter: true });

    const row = await screen.findByTestId("project-issue-row");
    expect(within(row).getByTestId("issue-key").textContent).toBe("#151");
    expect(screen.getByText("GitHub Issues")).toBeTruthy();
    expect(screen.getByTestId("sync-line").textContent).toBe("Not synced yet");
    expect(screen.getByRole("button", { name: /Sync/ })).toBeTruthy();
  });

  it("says plainly when the project has no issue tracker", async () => {
    const client = createMockClient();
    const issues = vi.fn(client.github.issues);
    client.github.issues = issues;
    const choose = vi.fn();
    renderWithClient(<ProjectIssues project={notes} onChooseTracker={choose} />, client);

    expect(screen.getByTestId("project-issues-none")).toBeTruthy();
    expect(screen.getByText("No issue tracker")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Choose an issue tracker" }));
    expect(choose).toHaveBeenCalled();
    expect(issues).not.toHaveBeenCalled();
  });

  it("shows no pull requests for a project without a code host", () => {
    const client = createMockClient();
    const prs = vi.fn(client.github.prs);
    client.github.prs = prs;
    renderWithClient(<ProjectPullRequests project={localItsaplan} />, client);

    expect(screen.getByText("Local-only project")).toBeTruthy();
    expect(screen.getByText(/no pull requests/)).toBeTruthy();
    expect(screen.queryByTestId("project-pulls")).toBeNull();
    expect(prs).not.toHaveBeenCalled();
  });

  it("lists a GitHub project's pull requests on their own tab, whatever its tracker", async () => {
    renderWithClient(<ProjectPullRequests project={githubItsaplan} />, undefined, {
      withRouter: true,
    });
    const tab = await screen.findByTestId("project-pulls");
    expect((await within(tab).findAllByTestId("github-pr-row")).length).toBeGreaterThan(0);
    expect(within(tab).queryByText(/^Issues/)).toBeNull();
  });

  it("shows itsaplan's own sync on a GitHub project whose issues live in itsaplan", async () => {
    const client = createMockClient();
    client.github.issues = async () => ({
      ...issuesResponse([trackerIssue(12, "CDEN-12", "Export")]),
      sync: {
        projectId: githubItsaplan.id,
        lastSyncAt: null,
        lastError: "itsaplan answered 503",
        intervalMs: 60_000,
        nextSyncAt: null,
      },
    });
    renderWithClient(<ProjectIssues project={githubItsaplan} />, client, { withRouter: true });

    expect(await screen.findByTestId("project-issue-row")).toBeTruthy();
    expect(screen.getByTestId("sync-line").textContent).toBe("Sync error: itsaplan answered 503");
    expect(screen.getByRole("button", { name: /Sync/ })).toBeTruthy();
  });

  it("shows the error and a retry, not an empty list, when the issues request fails", async () => {
    const client = createMockClient();
    const issues = vi
      .fn<typeof client.github.issues>()
      .mockRejectedValueOnce(new Error("itsaplan is unreachable"))
      .mockResolvedValueOnce(issuesResponse([trackerIssue(12, "CDEN-12", "Export")], false));
    client.github.issues = issues;
    renderWithClient(<ProjectIssues project={localItsaplan} />, client, { withRouter: true });

    const error = await screen.findByTestId("list-error");
    expect(within(error).getByText("Couldn't load issues")).toBeTruthy();
    expect(within(error).getByText("itsaplan is unreachable")).toBeTruthy();
    expect(screen.queryByText("No issues.")).toBeNull();

    fireEvent.click(within(error).getByRole("button", { name: /Retry/ }));
    expect(await screen.findByTestId("project-issue-row")).toBeTruthy();
    expect(screen.queryByTestId("list-error")).toBeNull();
    expect(issues).toHaveBeenCalledTimes(2);
  });

  it("still says No issues. for a tracker with no issues", async () => {
    const client = createMockClient();
    client.github.issues = async () => issuesResponse([], false);
    renderWithClient(<ProjectIssues project={localItsaplan} />, client, { withRouter: true });

    expect(await screen.findByText("No issues.")).toBeTruthy();
    expect(screen.queryByTestId("list-error")).toBeNull();
  });

  it("shows the error and a retry, not an empty list, when the pull requests request fails", async () => {
    const client = createMockClient();
    const real = client.github.prs;
    const prs = vi
      .fn<typeof client.github.prs>()
      .mockRejectedValueOnce(new Error("GitHub returned 500"))
      .mockImplementation(real);
    client.github.prs = prs;
    renderWithClient(<ProjectPullRequests project={githubItsaplan} />, client, {
      withRouter: true,
    });

    const error = await screen.findByTestId("list-error");
    expect(within(error).getByText("Couldn't load pull requests")).toBeTruthy();
    expect(within(error).getByText("GitHub returned 500")).toBeTruthy();
    expect(screen.queryByText("No pull requests.")).toBeNull();

    fireEvent.click(within(error).getByRole("button", { name: /Retry/ }));
    expect((await screen.findAllByTestId("github-pr-row")).length).toBeGreaterThan(0);
    expect(screen.queryByTestId("list-error")).toBeNull();
  });

  it("opens the Pull requests tab from links to the old GitHub tab", () => {
    expect(projectSearch({ tab: "github" })).toEqual({ tab: "pulls" });
    expect(projectSearch({ tab: "issues" })).toEqual({ tab: "issues" });
    expect(projectSearch({ tab: "pulls", archived: "1" })).toEqual({
      tab: "pulls",
      archived: true,
    });
    expect(projectSearch({ tab: "settings" })).toEqual({ tab: "settings" });
    expect(projectSearch({ tab: "nope" })).toEqual({});
  });

  it("names the tracker a project's issues come from", () => {
    expect(trackerSource(null)).toBeNull();
    expect(trackerSource({ kind: "github" })).toBe("GitHub Issues");
    expect(trackerSource(itsaplan)).toBe("itsaplan · CDEN");
    expect(trackerSource({ ...itsaplan, projectRef: "storefront.CDEN" })).toBe(
      "itsaplan · storefront.CDEN",
    );
  });
});
