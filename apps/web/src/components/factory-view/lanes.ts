import type { FactoryGroupRef, FactoryWorkItem } from "@codeden/contracts";
import { useState } from "react";
import { VIEW_STAGES, type ViewCard, type ViewPipeline, type ViewStageId } from "./stages";

/**
 * The board's swimlanes (FR-F8, FR-L13): the pipeline split into rows by the items' epic, cycle or
 * initiative. Only trackers with epics, cycles or initiatives give items one (itsaplan); elsewhere
 * (GitHub, NFR-3) there is nothing to split by and the board stays as it is.
 */

const LANES_KEY = "codeden.factoryView.lanes";

/** How the board splits into lanes: not at all, by epic, by cycle, or by initiative. */
export type LaneMode = "none" | "epic" | "cycle" | "initiative";

export const LANE_LABEL: Record<LaneMode, string> = {
  none: "None",
  epic: "Epic",
  cycle: "Cycle",
  initiative: "Initiative",
};

/** The lane of the items without an epic (or cycle, or initiative). */
const NO_GROUP: Record<Exclude<LaneMode, "none">, string> = {
  epic: "No epic",
  cycle: "No cycle",
  initiative: "No initiative",
};

export interface Lane {
  /** The epic's key, the cycle's id or the initiative's name; null for the items without one. */
  id: string | null;
  /** "CDEN-6 · Software factory on trackers", "Cycle 2", or "No epic". */
  label: string;
  /** The epic's title or the cycle's name; empty for the items without one. */
  name: string;
  /** The cards of each stage in this lane. */
  stages: Record<ViewStageId, ViewCard[]>;
  /** The cards in the lane, all stages. */
  count: number;
}

function groupOf(item: FactoryWorkItem, mode: Exclude<LaneMode, "none">): FactoryGroupRef | null {
  return item[mode] ?? null;
}

function allCards(p: ViewPipeline): ViewCard[] {
  return [...Object.values(p.stages).flat(), ...p.needsYou];
}

/**
 * The lane modes the board can offer: `none` always, `epic` and `cycle` only when some item has
 * one, and `initiative` only when some item has one and the tracker has initiatives
 * (`capabilities.initiatives`, FR-L13; never on GitHub, NFR-3). With only `none` the toggle isn't
 * shown.
 */
export function laneModesOf(p: ViewPipeline, initiatives = false): LaneMode[] {
  const cards = allCards(p);
  const modes: LaneMode[] = ["none"];
  if (cards.some((c) => c.item.epic)) modes.push("epic");
  if (cards.some((c) => c.item.cycle)) modes.push("cycle");
  if (initiatives && cards.some((c) => c.item.initiative)) modes.push("initiative");
  return modes;
}

function emptyStages(): Record<ViewStageId, ViewCard[]> {
  return Object.fromEntries(VIEW_STAGES.map((s) => [s.id, []])) as unknown as Record<
    ViewStageId,
    ViewCard[]
  >;
}

/** "CDEN-6 · Software factory on trackers" for an epic, the name for a cycle or an initiative. */
function laneLabel(group: FactoryGroupRef, mode: Exclude<LaneMode, "none">): string {
  if (mode !== "epic") return group.name || group.id;
  return group.name ? `${group.id} · ${group.name}` : group.id;
}

/**
 * The pipeline's stage cards (not the "Needs you" lane, which stays above the board) in one lane
 * per epic, cycle or initiative, by name then key as the scorecard lists them, then the lane of
 * the items without one. With `withNoGroup` that last lane is kept even when empty (it holds the
 * scout and the held issues, which belong to no epic, cycle or initiative).
 */
export function lanesOf(
  p: ViewPipeline,
  mode: Exclude<LaneMode, "none">,
  withNoGroup = false,
): Lane[] {
  const lanes = new Map<string, Lane>();
  const none: Lane = {
    id: null,
    label: NO_GROUP[mode],
    name: "",
    stages: emptyStages(),
    count: 0,
  };
  for (const stage of VIEW_STAGES) {
    for (const card of p.stages[stage.id]) {
      const group = groupOf(card.item, mode);
      let lane = none;
      if (group) {
        lane = lanes.get(group.id) ?? {
          id: group.id,
          label: laneLabel(group, mode),
          name: group.name,
          stages: emptyStages(),
          count: 0,
        };
        lanes.set(group.id, lane);
      }
      lane.stages[stage.id].push(card);
      lane.count += 1;
    }
  }
  // As the scorecard orders its groups: by name, then key.
  const order = (l: Lane) => `${l.name}\u0000${l.id ?? ""}`;
  const sorted = [...lanes.values()].sort((a, b) =>
    order(a).localeCompare(order(b), "en", { numeric: true }),
  );
  return none.count > 0 || withNoGroup ? [...sorted, none] : sorted;
}

/** The stored lane mode: `epic`, `cycle` or `initiative`; anything else, or nothing, is `none`. */
export function storedLaneMode(value: string | null): LaneMode {
  return value === "epic" || value === "cycle" || value === "initiative" ? value : "none";
}

export interface LaneChoice {
  /** What the board shows: the stored choice when this board offers it, else `none`. */
  mode: LaneMode;
  set: (mode: LaneMode) => void;
}

/**
 * The board's lane mode, remembered per browser like the view mode. A stored choice the board
 * doesn't offer (a GitHub project, a tracker without cycles) shows the board without lanes, and
 * comes back where it is offered.
 */
export function useLaneMode(offered: readonly LaneMode[]): LaneChoice {
  const [stored, setStored] = useState(() => storedLaneMode(localStorage.getItem(LANES_KEY)));
  return {
    mode: offered.includes(stored) ? stored : "none",
    set: (next) => {
      localStorage.setItem(LANES_KEY, next);
      setStored(next);
    },
  };
}
