import type {
  FactoryGroupStats,
  FactoryScorecard,
  FactoryWorkItem,
  ScorecardDays,
  ScorecardGroupBy,
} from "@codeden/contracts";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { doneShare, groupLabel, hasGroups } from "@/components/factory/scorecard";
import { ScorecardCard } from "@/components/factory/scorecard-card";
import { createMockClient } from "@/lib/api/mock";
import { demoGroups } from "@/lib/api/mock/factory-groups";
import { w } from "./scene-fixtures";
import { renderWithClient } from "./utils";

/** The scorecard's work per epic and per cycle (CDEN-54, FR-F8). */

const stats = (
  group: FactoryGroupStats["group"],
  patch: Partial<FactoryGroupStats> = {},
): FactoryGroupStats => ({
  group,
  done: 3,
  total: 5,
  prsMerged: 4,
  spendUsd: 12.5,
  blocked: 1,
  ...patch,
});

const EPICS = [
  stats({ id: "CDEN-10", name: "Docs" }, { done: 1, total: 4, blocked: 0 }),
  stats({ id: "CDEN-6", name: "Software factory" }),
  stats(null, { done: 0, total: 2, prsMerged: 0, spendUsd: 0.75, blocked: 0 }),
];
const CYCLES = [stats({ id: "c3", name: "Cycle 3" }), stats(null, { total: 1, done: 1 })];

const card = (days: ScorecardDays, groupBy?: ScorecardGroupBy, groups?: FactoryGroupStats[]) =>
  ({
    projectId: "p-app",
    days,
    since: new Date().toISOString(),
    finished: 0,
    builders: [],
    reviewers: [],
    pairs: [],
    ...(groupBy ? { groupBy, groups: groups ?? [] } : {}),
  }) satisfies FactoryScorecard;

/** Open the collapsed card, as a click on its summary does. */
const open = () => {
  const details = screen.getByTestId("factory-scorecard") as HTMLDetailsElement;
  details.open = true;
  fireEvent(details, new Event("toggle"));
};

describe("the scorecard groups' figures", () => {
  it("names epics by key and title, cycles by name, and the rest", () => {
    expect(groupLabel({ id: "CDEN-6", name: "Software factory" }, "epic")).toBe(
      "CDEN-6 · Software factory",
    );
    expect(groupLabel({ id: "CDEN-6", name: "" }, "epic")).toBe("CDEN-6");
    expect(groupLabel({ id: "c3", name: "Cycle 3" }, "cycle")).toBe("Cycle 3");
    expect(groupLabel(null, "epic")).toBe("No epic");
    expect(groupLabel(null, "cycle")).toBe("No cycle");
  });

  it("has groups only when some item is in an epic or cycle", () => {
    expect(hasGroups(EPICS)).toBe(true);
    expect(hasGroups([stats(null)])).toBe(false);
    expect(hasGroups([])).toBe(false);
    expect(hasGroups(undefined)).toBe(false);
    expect(doneShare(stats(null, { done: 0, total: 0 }))).toBe(0);
    expect(doneShare(stats(null, { done: 1, total: 4 }))).toBe(0.25);
  });
});

describe("the scorecard's work by epic and cycle", () => {
  it("shows each epic's and cycle's done/total, PRs merged, spend and blocked", async () => {
    const client = createMockClient();
    const scorecard = vi.fn(async (_id: string, days: ScorecardDays, by?: ScorecardGroupBy) =>
      card(days, by, by === "epic" ? EPICS : by === "cycle" ? CYCLES : undefined),
    );
    client.factory.scorecard = scorecard;
    renderWithClient(<ScorecardCard projectId="p-app" />, client);
    expect(scorecard).not.toHaveBeenCalled();
    open();

    const section = await screen.findByTestId("factory-scorecard-groups");
    expect(scorecard).toHaveBeenCalledWith("p-app", 30, "epic");
    expect(scorecard).toHaveBeenCalledWith("p-app", 30, "cycle");
    expect(section.dataset.by).toBe("epic");
    const rows = within(section).getAllByTestId("factory-scorecard-group");
    expect(rows.map((r) => r.querySelector("td")?.textContent)).toEqual([
      "CDEN-10 · Docs",
      "CDEN-6 · Software factory",
      "No epic",
    ]);
    const factory = rows[1] as HTMLElement;
    expect(factory.textContent).toContain("3/5");
    expect(factory.textContent).toContain("$12.50");
    expect(within(factory).getByRole("img", { name: "3 of 5 done" })).toBeTruthy();
    const cells = [...factory.querySelectorAll("td")].map((c) => c.textContent);
    expect(cells.slice(2)).toEqual(["4", "$12.50", "1"]);

    fireEvent.click(within(section).getByRole("button", { name: "Cycle" }));
    const cycles = screen.getAllByTestId("factory-scorecard-group");
    expect(cycles.map((r) => r.querySelector("td")?.textContent)).toEqual(["Cycle 3", "No cycle"]);
  });

  it("offers only the grouping the tracker has", async () => {
    const client = createMockClient();
    client.factory.scorecard = async (_id, days, by) =>
      card(days, by, by === "cycle" ? CYCLES : by === "epic" ? [] : undefined);
    renderWithClient(<ScorecardCard projectId="p-app" />, client);
    open();
    const section = await screen.findByTestId("factory-scorecard-groups");
    expect(section.dataset.by).toBe("cycle");
    expect(within(section).queryByRole("button", { name: "Epic" })).toBeNull();
  });

  it("draws nothing for a project without epics or cycles (GitHub)", async () => {
    const client = createMockClient();
    const scorecard = vi.fn(async (_id: string, days: ScorecardDays, by?: ScorecardGroupBy) =>
      card(days, by, []),
    );
    client.factory.scorecard = scorecard;
    renderWithClient(<ScorecardCard projectId="p-app" />, client);
    open();
    await waitFor(() => expect(scorecard).toHaveBeenCalledWith("p-app", 30, "cycle"));
    await screen.findByText(/No finished factory work/);
    expect(screen.queryByTestId("factory-scorecard-groups")).toBeNull();
    expect(screen.queryByTestId("factory-scorecard-groups-error")).toBeNull();
  });

  // CDEN-298: a failed grouped request must not look like "this tracker has no epics or cycles".
  it("says when the work by epic fails to load, and Retry asks again", async () => {
    const client = createMockClient();
    let epicFails = true;
    const scorecard = vi.fn(async (_id: string, days: ScorecardDays, by?: ScorecardGroupBy) => {
      if (by === "epic" && epicFails) throw new Error("projection read failed");
      return card(days, by, by === "epic" ? EPICS : by === "cycle" ? [] : undefined);
    });
    client.factory.scorecard = scorecard;
    renderWithClient(<ScorecardCard projectId="p-app" />, client);
    open();

    const error = await screen.findByTestId("factory-scorecard-groups-error");
    expect(error.textContent).toContain("Couldn't load the work by epic: projection read failed");
    expect(screen.queryByTestId("factory-scorecard-groups-table")).toBeNull();
    const epicCalls = () => scorecard.mock.calls.filter(([, , by]) => by === "epic").length;
    const before = epicCalls();

    epicFails = false;
    fireEvent.click(within(error).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(epicCalls()).toBe(before + 1));
    const section = await screen.findByTestId("factory-scorecard-groups-table");
    expect(within(section).getAllByTestId("factory-scorecard-group")).toHaveLength(3);
    expect(screen.queryByTestId("factory-scorecard-groups-error")).toBeNull();
  });

  it("still offers the cycles when only the epics fail", async () => {
    const client = createMockClient();
    client.factory.scorecard = async (_id, days, by) => {
      if (by === "epic") throw new Error("boom");
      return card(days, by, by === "cycle" ? CYCLES : undefined);
    };
    renderWithClient(<ScorecardCard projectId="p-app" />, client);
    open();

    const error = await screen.findByTestId("factory-scorecard-groups-error");
    expect(error.textContent).toContain("Couldn't load the work by epic: boom");
    const section = screen.getByTestId("factory-scorecard-groups");
    expect(section.dataset.by).toBe("cycle");
    const rows = within(section).getAllByTestId("factory-scorecard-group");
    expect(rows.map((r) => r.querySelector("td")?.textContent)).toEqual(["Cycle 3", "No cycle"]);
  });
});

describe("the mock client's groups (dev only)", () => {
  const item = (id: string, n: number, patch: Partial<FactoryWorkItem>) => w(id, n, patch);

  it("counts as the server does, and gives none when no item has a group", () => {
    const epic = { id: "HRTH-12", name: "Checkout" };
    const items = [
      item("a", 1, { stage: "merged", epic, mergedAt: new Date().toISOString() }),
      item("b", 2, {
        stage: "backlog",
        step: "queued",
        epic,
        ineligible: [{ code: "blocked", text: "waiting on HRTH-41", keys: ["HRTH-41"] }],
      }),
      item("c", 3, { stage: "rejected", epic }),
      item("d", 4, { stage: "backlog", step: "queued" }),
    ];
    const groups = demoGroups(items, "epic");
    expect(
      groups.map((g) => [g.group?.id ?? null, g.done, g.total, g.prsMerged, g.blocked]),
    ).toEqual([
      ["HRTH-12", 1, 2, 1, 1],
      [null, 0, 1, 0, 0],
    ]);
    expect(demoGroups(items, "cycle")).toEqual([]);
  });

  it("answers a grouped scorecard with no groups for the demo GitHub project", async () => {
    const client = createMockClient();
    const s = await client.factory.scorecard("p-storefront", 30, "epic");
    expect(s.groupBy).toBe("epic");
    expect(s.groups).toEqual([]);
    expect((await client.factory.scorecard("p-storefront", 30)).groups).toBeUndefined();
  });
});
