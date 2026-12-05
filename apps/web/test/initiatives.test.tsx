import type {
  FactoryGroupStats,
  FactoryScorecard,
  FactoryWorkItem,
  GithubIssue,
  Project,
  ScorecardDays,
  ScorecardGroupBy,
  TrackerCapabilities,
} from "@codeden/contracts";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { groupLabel } from "@/components/factory/scorecard";
import { ScorecardCard } from "@/components/factory/scorecard-card";
import { laneModesOf, lanesOf, storedLaneMode } from "@/components/factory-view/lanes";
import { PipelineBoard } from "@/components/factory-view/pipeline-board";
import { viewPipeline } from "@/components/factory-view/stages";
import { ProjectIssues } from "@/components/project/project-issues";
import type { CodeDenClient } from "@/lib/api/client";
import { createMockClient } from "@/lib/api/mock";
import { demoGroups } from "@/lib/api/mock/factory-groups";
import { projects as fixtureProjects } from "@/lib/api/mock/fixtures/world";
import { itsaplanDemoIssues } from "@/lib/api/mock/itsaplan-demo";
import { buildIssueTree, flattenTree, issueInitiatives, NO_INITIATIVE } from "@/lib/issue-tree";
import { NOW, status, w } from "./scene-fixtures";
import { renderWithClient } from "./utils";

// CDEN-68 (FR-L13): initiatives on the Issues tab, the factory board's lanes and the scorecard,
// only for a tracker with `capabilities.initiatives`; GitHub projects stay as they were (NFR-3).

const CAPS: TrackerCapabilities = {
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
};

/** A mock client whose tracker reports these capabilities, with the demo issues listed. */
function clientWith(capabilities: TrackerCapabilities | null, issues: GithubIssue[] = []) {
  const client = createMockClient();
  client.projectTrackers.get = async () => ({
    tracker: null,
    availability: { state: "ready" },
    capabilities,
  });
  client.github.issues = async () => ({
    connection: { connected: true, source: null, login: null, message: null },
    sync: null,
    issues,
    availability: { state: "ready" },
  });
  return client;
}
const withInitiatives = (issues: GithubIssue[] = []) =>
  clientWith({ ...CAPS, initiatives: true }, issues);

const demo = itsaplanDemoIssues();
const notes = fixtureProjects.find((p) => p.id === "p-notes") as Project;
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
const storefront = fixtureProjects.find((p) => p.id === "p-storefront") as Project;

afterEach(() => localStorage.clear());

describe("the Issues tab's initiatives", () => {
  it("lists the initiatives and filters the tree by one, keeping parents for context", () => {
    expect(issueInitiatives(demo)).toEqual([
      { id: "1", name: "Cross-device sync" },
      { id: "2", name: "Data portability" },
    ]);
    const keys = (initiative: string) =>
      flattenTree(buildIssueTree(demo, { phaseId: null, type: null, initiative })).map(
        (n) => `${n.issue.key}${n.match ? "" : " (context)"}`,
      );
    expect(keys("2")).toEqual(["NOTE-20", "NOTE-21"]);
    // NOTE-22 has no initiative of its own; its epic stays above it, dimmed.
    expect(keys(NO_INITIATIVE)).toEqual(["NOTE-20 (context)", "NOTE-22", "NOTE-25"]);
  });

  it("offers same-titled initiatives apart, by id (CDEN-302)", () => {
    const [a, b, c] = demo;
    const issues = [
      { ...a, initiative: "Roadmap", initiativeId: "7" },
      { ...b, initiative: "Roadmap", initiativeId: "8" },
      { ...c, initiative: "Roadmap", initiativeId: "7" },
    ] as typeof demo;
    expect(issueInitiatives(issues)).toEqual([
      { id: "7", name: "Roadmap" },
      { id: "8", name: "Roadmap" },
    ]);
  });

  it("shows each issue's initiative badge and a filter next to cycle and type", async () => {
    renderWithClient(<ProjectIssues project={itsaplanNotes} />, withInitiatives(demo), {
      withRouter: true,
    });
    const tree = await screen.findByTestId("project-issue-tree");
    const filter = await within(tree).findByLabelText("Initiative");
    const labels = [...tree.querySelectorAll("label")].map((l) => l.textContent);
    expect(labels).toEqual(["Cycle", "Type", "Initiative"]);
    const rows = within(tree).getAllByTestId("project-issue-row");
    expect(within(rows[0] as HTMLElement).getByTestId("issue-initiative-badge").textContent).toBe(
      "Cross-device sync",
    );
    // The bug in no initiative has no badge.
    expect(within(rows[7] as HTMLElement).queryByTestId("issue-initiative-badge")).toBeNull();

    fireEvent.change(filter, { target: { value: "2" } });
    const filtered = within(tree).getAllByTestId("project-issue-row");
    expect(filtered.map((r) => r.textContent?.match(/NOTE-\d+/)?.[0])).toEqual([
      "NOTE-20",
      "NOTE-21",
    ]);
    fireEvent.click(within(tree).getByRole("button", { name: "Clear filters" }));
    expect(within(tree).getAllByTestId("project-issue-row")).toHaveLength(8);
  });

  it("shows no badge or filter on a tracker without initiatives", async () => {
    renderWithClient(<ProjectIssues project={itsaplanNotes} />, clientWith(CAPS, demo), {
      withRouter: true,
    });
    const tree = await screen.findByTestId("project-issue-tree");
    await waitFor(() => expect(within(tree).getAllByTestId("project-issue-row")).toHaveLength(8));
    expect(within(tree).queryByLabelText("Initiative")).toBeNull();
    expect(within(tree).queryByTestId("issue-initiative-badge")).toBeNull();
  });

  it("leaves a GitHub project's flat list as it was (NFR-3)", async () => {
    const client = createMockClient();
    const issues = vi.spyOn(client.github, "issues");
    renderWithClient(<ProjectIssues project={storefront} />, client, { withRouter: true });
    const rows = await screen.findAllByTestId("project-issue-row");
    expect(rows.length).toBeGreaterThan(0);
    expect(issues).toHaveBeenCalledWith("p-storefront", "open");
    expect(screen.queryByTestId("project-issue-tree")).toBeNull();
    expect(screen.queryByTestId("issue-initiative-badge")).toBeNull();
    expect(screen.queryByLabelText("Initiative")).toBeNull();
  });
});

const billing = { id: "3", name: "Billing" };
const search = { id: "4", name: "Search" };
const queued = (id: string, n: number, patch: Partial<FactoryWorkItem> = {}) =>
  w(id, n, { stage: "backlog", step: "queued", ...patch });
const placed = status({
  backlog: [
    queued("a", 1, { initiative: search }),
    queued("b", 2, { initiative: billing }),
    queued("c", 3, { initiative: billing }),
    queued("d", 4),
  ],
});

async function board(client: CodeDenClient) {
  renderWithClient(
    <PipelineBoard
      f={placed}
      pipeline={viewPipeline(placed, new Map(), NOW)}
      now={NOW}
      onOpen={() => {}}
    />,
    client,
    { withRouter: true },
  );
  await screen.findByTestId("factory-view-pipeline");
}

describe("the board's initiative lanes", () => {
  it("offers initiative lanes only where the tracker has initiatives", () => {
    const p = viewPipeline(placed, new Map(), NOW);
    expect(laneModesOf(p, true)).toEqual(["none", "initiative"]);
    expect(laneModesOf(p)).toEqual(["none"]);
    expect(storedLaneMode("initiative")).toBe("initiative");
    expect(lanesOf(p, "initiative").map((l) => [l.label, l.count])).toEqual([
      ["Billing", 2],
      ["Search", 1],
      ["No initiative", 1],
    ]);
  });

  it("splits the board by initiative, with a lane for the rest", async () => {
    await board(withInitiatives());
    fireEvent.click(await screen.findByTestId("factory-view-lanes-initiative"));
    const lanes = screen.getAllByTestId("factory-view-lane");
    expect(lanes.map((l) => l.dataset.lane)).toEqual(["3", "4", ""]);
    expect(within(lanes[0] as HTMLElement).getAllByTestId("factory-view-card")).toHaveLength(2);
    expect(within(lanes[2] as HTMLElement).getByText("No initiative")).toBeTruthy();
    expect(localStorage.getItem("codeden.factoryView.lanes")).toBe("initiative");
  });

  it("has no initiative option on a GitHub project, even with a stored choice", async () => {
    localStorage.setItem("codeden.factoryView.lanes", "initiative");
    await board(clientWith(null));
    expect(screen.queryByTestId("factory-view-lanes-toggle")).toBeNull();
    expect(screen.queryByTestId("factory-view-lane")).toBeNull();
  });
});

const stats = (group: FactoryGroupStats["group"], patch: Partial<FactoryGroupStats> = {}) => ({
  group,
  done: 3,
  total: 5,
  prsMerged: 4,
  spendUsd: 12.5,
  blocked: 1,
  ...patch,
});
const EPICS = [stats({ id: "CDEN-6", name: "Software factory" })];
const INITIATIVES = [
  stats(billing, { done: 1, total: 2, prsMerged: 1, spendUsd: 3, blocked: 0 }),
  stats(null, { done: 0, total: 1, prsMerged: 0, spendUsd: 0.5, blocked: 1 }),
];
const card = (days: ScorecardDays, groupBy?: ScorecardGroupBy): FactoryScorecard => ({
  projectId: "p-app",
  days,
  since: new Date().toISOString(),
  finished: 0,
  builders: [],
  reviewers: [],
  pairs: [],
  ...(groupBy
    ? { groupBy, groups: groupBy === "epic" ? EPICS : groupBy === "initiative" ? INITIATIVES : [] }
    : {}),
});
const openCard = () => {
  const details = screen.getByTestId("factory-scorecard") as HTMLDetailsElement;
  details.open = true;
  fireEvent(details, new Event("toggle"));
};

describe("the scorecard by initiative", () => {
  it("shows done/total, PRs merged, spend and blocked per initiative beside epics", async () => {
    const client = withInitiatives();
    const scorecard = vi.fn(async (_id: string, days: ScorecardDays, by?: ScorecardGroupBy) =>
      card(days, by),
    );
    client.factory.scorecard = scorecard;
    renderWithClient(<ScorecardCard projectId="p-app" />, client);
    openCard();
    const section = await screen.findByTestId("factory-scorecard-groups");
    await waitFor(() => expect(scorecard).toHaveBeenCalledWith("p-app", 30, "initiative"));
    fireEvent.click(await within(section).findByRole("button", { name: "Initiative" }));
    expect(section.dataset.by).toBe("initiative");
    const rows = within(section).getAllByTestId("factory-scorecard-group");
    expect(rows.map((r) => [...r.querySelectorAll("td")].map((c) => c.textContent))).toEqual([
      ["Billing", "1/2", "1", "$3.00", "0"],
      ["No initiative", "0/1", "0", "$0.50", "1"],
    ]);
    expect(groupLabel(billing, "initiative")).toBe("Billing");
  });

  it("never asks for initiatives on a tracker without them (GitHub)", async () => {
    const client = clientWith(null);
    const scorecard = vi.fn(async (_id: string, days: ScorecardDays, by?: ScorecardGroupBy) =>
      card(days, by),
    );
    client.factory.scorecard = scorecard;
    renderWithClient(<ScorecardCard projectId="p-app" />, client);
    openCard();
    const section = await screen.findByTestId("factory-scorecard-groups");
    expect(within(section).queryByRole("button", { name: "Initiative" })).toBeNull();
    expect(scorecard).not.toHaveBeenCalledWith("p-app", 30, "initiative");
  });

  it("counts the mock's initiatives as the server does (dev only)", () => {
    const items = [
      queued("a", 1, {
        initiative: billing,
        stage: "merged",
        mergedAt: new Date(NOW).toISOString(),
      }),
      queued("b", 2, { initiative: billing }),
      queued("c", 3),
    ];
    expect(
      demoGroups(items, "initiative").map((g) => [g.group?.name ?? null, g.done, g.total]),
    ).toEqual([
      ["Billing", 1, 2],
      [null, 0, 1],
    ]);
  });
});
