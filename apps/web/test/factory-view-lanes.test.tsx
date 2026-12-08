import type { FactoryWorkItem } from "@codeden/contracts";
import { fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { laneModesOf, lanesOf, storedLaneMode } from "@/components/factory-view/lanes";
import { PipelineBoard } from "@/components/factory-view/pipeline-board";
import { viewPipeline } from "@/components/factory-view/stages";
import { ViewCardButton } from "@/components/factory-view/view-card";
import { NOW, status, w } from "./scene-fixtures";
import { renderWithClient } from "./utils";

/** The board's swimlanes by epic or cycle and the cards' parent keys (CDEN-54, FR-F8). */

const factory = { id: "CDEN-6", name: "Software factory" };
const docs = { id: "CDEN-10", name: "Docs" };
const c3 = { id: "c3", name: "Cycle 3" };
const c4 = { id: "c4", name: "Cycle 4" };

const queued = (id: string, n: number, patch: Partial<FactoryWorkItem> = {}) =>
  w(id, n, { stage: "backlog", step: "queued", ...patch });

/** Items as a nesting tracker gives them: two epics, two cycles, one item with neither. */
const tracked = status({
  backlog: [
    queued("a", 1, { parentKey: "CDEN-6", epic: factory, cycle: c4 }),
    queued("b", 2, { parentKey: "CDEN-10", epic: docs, cycle: c3 }),
    queued("c", 3, { parentKey: "CDEN-6", epic: factory, cycle: c3 }),
    queued("d", 4),
  ],
});

/** The same items on a GitHub project: no parent, epic or cycle (NFR-3). */
const github = status({ backlog: [queued("a", 1), queued("b", 2)] });

/** The board as the Factory view draws it (the guide links need the router); resolves once drawn. */
async function board(f: typeof tracked) {
  const r = renderWithClient(
    <PipelineBoard f={f} pipeline={viewPipeline(f, new Map(), NOW)} now={NOW} onOpen={() => {}} />,
    undefined,
    { withRouter: true },
  );
  await screen.findByTestId("factory-view-pipeline");
  return r;
}

afterEach(() => localStorage.clear());

describe("the swimlanes' grouping", () => {
  it("offers epic and cycle only when items have them", () => {
    expect(laneModesOf(viewPipeline(tracked, new Map(), NOW))).toEqual(["none", "epic", "cycle"]);
    expect(laneModesOf(viewPipeline(github, new Map(), NOW))).toEqual(["none"]);
    const epicsOnly = status({ backlog: [queued("a", 1, { parentKey: "X-1", epic: factory })] });
    expect(laneModesOf(viewPipeline(epicsOnly, new Map(), NOW))).toEqual(["none", "epic"]);
  });

  it("puts one lane per epic, by name, then the items without one", () => {
    const lanes = lanesOf(viewPipeline(tracked, new Map(), NOW), "epic");
    expect(lanes.map((l) => [l.label, l.count])).toEqual([
      ["CDEN-10 · Docs", 1],
      ["CDEN-6 · Software factory", 2],
      ["No epic", 1],
    ]);
    const cycles = lanesOf(viewPipeline(tracked, new Map(), NOW), "cycle");
    expect(cycles.map((l) => l.label)).toEqual(["Cycle 3", "Cycle 4", "No cycle"]);
  });

  it("keeps the lane without a group only when asked to or when it has cards", () => {
    const all = status({ backlog: [queued("a", 1, { parentKey: "CDEN-6", epic: factory })] });
    const p = viewPipeline(all, new Map(), NOW);
    expect(lanesOf(p, "epic").map((l) => l.id)).toEqual(["CDEN-6"]);
    expect(lanesOf(p, "epic", true).map((l) => l.id)).toEqual(["CDEN-6", null]);
  });

  it("reads a stored choice, and anything else as no lanes", () => {
    expect(storedLaneMode("epic")).toBe("epic");
    expect(storedLaneMode("cycle")).toBe("cycle");
    expect(storedLaneMode("bogus")).toBe("none");
    expect(storedLaneMode(null)).toBe("none");
  });
});

describe("the board's swimlane toggle", () => {
  it("is not shown on a GitHub project, and the board is drawn as before", async () => {
    localStorage.setItem("codeden.factoryView.lanes", "epic");
    await board(github);
    expect(screen.queryByTestId("factory-view-lanes-toggle")).toBeNull();
    expect(screen.queryByTestId("factory-view-lane")).toBeNull();
    expect(screen.getAllByTestId("factory-view-stage")).toHaveLength(6);
  });

  it("starts without lanes, splits by epic or cycle, and remembers the choice", async () => {
    const { unmount } = await board(tracked);
    const toggle = screen.getByTestId("factory-view-lanes-toggle");
    expect(
      within(toggle)
        .getAllByRole("button")
        .map((b) => b.textContent),
    ).toEqual(["None", "Epic", "Cycle"]);
    expect(screen.queryByTestId("factory-view-lane")).toBeNull();

    fireEvent.click(screen.getByTestId("factory-view-lanes-epic"));
    const lanes = screen.getAllByTestId("factory-view-lane");
    expect(lanes.map((l) => l.dataset.lane)).toEqual(["CDEN-10", "CDEN-6", ""]);
    expect(within(lanes[1] as HTMLElement).getAllByTestId("factory-view-card")).toHaveLength(2);
    expect(within(lanes[2] as HTMLElement).getByText("No epic")).toBeTruthy();
    expect(localStorage.getItem("codeden.factoryView.lanes")).toBe("epic");

    fireEvent.click(screen.getByTestId("factory-view-lanes-cycle"));
    expect(screen.getAllByTestId("factory-view-lane").map((l) => l.dataset.lane)).toEqual([
      "c3",
      "c4",
      "",
    ]);
    unmount();

    // Opened again, the board comes back in cycle lanes.
    await board(tracked);
    expect(screen.getByTestId("factory-view-lanes-cycle").getAttribute("aria-pressed")).toBe(
      "true",
    );
    expect(screen.getAllByTestId("factory-view-lane")).toHaveLength(3);

    fireEvent.click(screen.getByTestId("factory-view-lanes-none"));
    expect(screen.queryByTestId("factory-view-lane")).toBeNull();
    expect(screen.getAllByTestId("factory-view-stage")).toHaveLength(6);
  });

  it("folds a lane from its header", async () => {
    localStorage.setItem("codeden.factoryView.lanes", "epic");
    await board(tracked);
    const lane = screen.getAllByTestId("factory-view-lane")[1] as HTMLElement;
    const header = within(lane).getByRole("button", { expanded: true });
    fireEvent.click(header);
    expect(header.getAttribute("aria-expanded")).toBe("false");
    expect(within(lane).queryAllByTestId("factory-view-card")).toHaveLength(0);
  });
});

describe("the card's parent key", () => {
  const card = (f: typeof tracked) => {
    const c = viewPipeline(f, new Map(), NOW).stages.type[0];
    if (!c) throw new Error("no card");
    return c;
  };

  it("shows the parent key, with the epic's title on hover and for screen readers", () => {
    const f = status({ backlog: [queued("a", 7, { parentKey: "CDEN-6", epic: factory })] });
    render(<ViewCardButton card={card(f)} now={NOW} onOpen={() => {}} />);
    const parent = screen.getByTestId("factory-view-card-parent");
    expect(parent.textContent).toBe("CDEN-6");
    expect(parent.getAttribute("title")).toBe("Part of CDEN-6: Software factory");
    expect(screen.getByRole("button").getAttribute("aria-label")).toContain(", part of CDEN-6,");
  });

  it("shows none without a parent (GitHub projects)", () => {
    render(<ViewCardButton card={card(github)} now={NOW} onOpen={() => {}} />);
    expect(screen.queryByTestId("factory-view-card-parent")).toBeNull();
    expect(screen.getByRole("button").getAttribute("aria-label")).not.toMatch(/part of/);
  });
});
