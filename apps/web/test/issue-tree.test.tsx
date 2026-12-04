import type { GithubIssue, Project, Session } from "@codeden/contracts";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ProjectIssues } from "@/components/project/project-issues";
import { SessionGithubBadges } from "@/components/thread/session-github-badges";
import { createMockClient } from "@/lib/api/mock";
import { sessions as fixtureSessions } from "@/lib/api/mock/fixtures/sessions";
import { projects as fixtureProjects } from "@/lib/api/mock/fixtures/world";
import { itsaplanDemoIssues } from "@/lib/api/mock/itsaplan-demo";
import {
  buildIssueTree,
  flattenTree,
  hasHierarchy,
  lifecycleContext,
  NO_CYCLE,
} from "@/lib/issue-tree";
import { renderWithClient } from "./utils";

// CDEN-46: the Issues tab's epic → story → subtask tree with cycle and blocked badges and its
// filters, the session header's place in the hierarchy, and GitHub's flat list as before.

const demo = itsaplanDemoIssues();
const keys = (issues: GithubIssue[], filter = { phaseId: null, type: null } as const) =>
  flattenTree(buildIssueTree(issues, filter)).map((n) => `${"  ".repeat(n.depth)}${n.issue.key}`);

describe("the issue tree", () => {
  it("nests epics, stories and subtasks by parent, children in number order", () => {
    expect(keys(demo)).toEqual([
      "NOTE-10",
      "  NOTE-13",
      "    NOTE-14",
      "  NOTE-16",
      "NOTE-20",
      "  NOTE-21",
      "  NOTE-22",
      "NOTE-25",
    ]);
  });

  it("makes an issue whose parent isn't listed a root, and survives a parent cycle", () => {
    const orphan = demo.filter((i) => i.key !== "NOTE-13");
    expect(keys(orphan)).toContain("NOTE-14");
    const looped = [
      { ...demo[0], key: "NOTE-1", number: 1, parentKey: "NOTE-2" },
      { ...demo[0], key: "NOTE-2", number: 2, parentKey: "NOTE-1" },
    ] as GithubIssue[];
    expect(keys(looped)).toEqual([]);
  });

  it("filters by cycle and type, keeping non-matching parents for context", () => {
    const cycle1 = flattenTree(buildIssueTree(demo, { phaseId: "c1", type: null }));
    expect(cycle1.map((n) => n.issue.key)).toEqual(["NOTE-20", "NOTE-21"]);
    const subtasks = flattenTree(buildIssueTree(demo, { phaseId: null, type: "Subtask" }));
    expect(subtasks.map((n) => [n.issue.key, n.match])).toEqual([
      ["NOTE-10", false],
      ["NOTE-13", false],
      ["NOTE-14", true],
    ]);
    const noCycle = flattenTree(buildIssueTree(demo, { phaseId: NO_CYCLE, type: null }));
    expect(noCycle.map((n) => [n.issue.key, n.match])).toEqual([
      ["NOTE-20", false],
      ["NOTE-22", true],
      ["NOTE-25", true],
    ]);
  });

  it("reads hierarchy only from a tracker that projects it", () => {
    expect(hasHierarchy(demo)).toBe(true);
    const github = demo.map(({ parentKey: _p, childCount: _c, ...rest }) => rest as GithubIssue);
    expect(hasHierarchy(github)).toBe(false);
  });

  it("says where an issue sits for the session header", () => {
    expect(lifecycleContext(demo.find((i) => i.key === "NOTE-14"))).toBe(
      "part of NOTE-13 · Cycle 2",
    );
    expect(lifecycleContext({ parentKey: null, phase: null })).toBeNull();
    expect(lifecycleContext(null)).toBeNull();
  });
});

const notes = fixtureProjects.find((p) => p.id === "p-notes") as Project;
const storefront = fixtureProjects.find((p) => p.id === "p-storefront") as Project;
const itsaplanNotes = {
  ...notes,
  tracker: {
    kind: "itsaplan",
    baseUrl: "https://plan.example.com/api",
    projectKey: "NOTE",
    identity: { itsaplanUserId: "u", username: "codeden", actsAs: "pm" },
    missingLabels: "create",
  },
} as Project;

function itsaplanClient() {
  const client = createMockClient();
  client.github.issues = async () => ({
    connection: { connected: true, source: null, login: null, message: null },
    sync: null,
    issues: demo,
    availability: { state: "ready" },
  });
  return client;
}

describe("the Issues tab (CDEN-46)", () => {
  it("shows an itsaplan project's issues as a tree with cycle and blocked badges", async () => {
    renderWithClient(<ProjectIssues project={itsaplanNotes} />, itsaplanClient(), {
      withRouter: true,
    });
    const tree = await screen.findByTestId("project-issue-tree");
    const rows = within(tree).getAllByTestId("project-issue-row");
    expect(rows.map((r) => r.dataset.depth ?? "0")).toEqual([
      "0",
      "1",
      "2",
      "1",
      "0",
      "1",
      "1",
      "0",
    ]);
    const pairing = rows[3] as HTMLElement;
    expect(within(pairing).getByTestId("issue-blocked-badge").textContent).toBe(
      "Blocked by NOTE-13",
    );
    expect(within(pairing).getByTestId("issue-cycle-badge").textContent).toBe("Cycle 2");
    expect(within(rows[0] as HTMLElement).getByTestId("issue-children-badge").textContent).toBe(
      "1/3",
    );
    expect(within(rows[0] as HTMLElement).getByText(/Epic/)).toBeTruthy();
  });

  it("filters the tree by cycle and by type", async () => {
    renderWithClient(<ProjectIssues project={itsaplanNotes} />, itsaplanClient(), {
      withRouter: true,
    });
    await screen.findByTestId("project-issue-tree");
    const shown = () => screen.getAllByTestId("issue-key").map((k) => k.textContent);

    fireEvent.change(screen.getByLabelText("Cycle"), { target: { value: "c1" } });
    expect(shown()).toEqual(["NOTE-20", "NOTE-21"]);
    fireEvent.change(screen.getByLabelText("Type"), { target: { value: "Bug" } });
    expect(screen.getByText("No issues match these filters.")).toBeTruthy();

    fireEvent.click(screen.getByRole("button", { name: "Clear filters" }));
    fireEvent.change(screen.getByLabelText("Type"), { target: { value: "Bug" } });
    expect(shown()).toEqual(["NOTE-25"]);
  });

  it("keeps a GitHub project's flat list, without tree, filters or badges", async () => {
    renderWithClient(<ProjectIssues project={storefront} />, createMockClient(), {
      withRouter: true,
    });
    const rows = await screen.findAllByTestId("project-issue-row");
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.dataset.depth === undefined)).toBe(true);
    expect(screen.queryByTestId("project-issue-tree")).toBeNull();
    expect(screen.queryByLabelText("Cycle")).toBeNull();
    expect(screen.queryByTestId("issue-cycle-badge")).toBeNull();
    expect(screen.queryByTestId("issue-blocked-badge")).toBeNull();
  });
});

describe("the session header (CDEN-46)", () => {
  const base = fixtureSessions.find((s) => s.id === "s-export") as Session;

  it("says which epic and cycle an itsaplan session's issue belongs to", async () => {
    const client = createMockClient();
    await client.projectTrackers.set("p-notes", {
      tracker: { kind: "itsaplan", projectKey: "OPS" },
      confirmReset: true,
    });
    const trackerIssue = demo.find((i) => i.key === "NOTE-14") ?? null;
    client.github.session = async () => ({
      connection: { connected: false, source: null, login: null, message: null },
      issue: { number: 14, url: "https://plan.example.com/i/14", key: "NOTE-14" },
      pr: null,
      trackerIssue,
    });
    const session = { ...base, issue: { number: 14, url: "https://x.test/14", key: "NOTE-14" } };
    renderWithClient(<SessionGithubBadges session={session} />, client);
    const context = await screen.findByTestId("session-issue-context");
    expect(context.textContent).toBe("· part of NOTE-13 · Cycle 2");
    expect(screen.getByTestId("session-github-badges").textContent).toContain("NOTE-14");
  });

  it("reads as before for a GitHub session", async () => {
    const session = fixtureSessions.find((s) => s.id === "s-checkout") as Session;
    const client = createMockClient();
    const real = client.github.session;
    const answered = vi.fn(real);
    client.github.session = answered;
    renderWithClient(<SessionGithubBadges session={session} />, client);
    // The server's answer arrived, with the projected GitHub issue (no hierarchy, no cycle).
    await waitFor(() => expect(answered).toHaveResolved());
    const res = await answered.mock.results[0]?.value;
    expect(res.trackerIssue).toMatchObject({ key: "#142" });
    await screen.findByTestId("session-github-badges");
    expect(screen.queryByTestId("session-issue-context")).toBeNull();
  });
});
