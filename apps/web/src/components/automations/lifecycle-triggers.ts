import type { AutomationEventName, ProjectTracker, TrackerKind } from "@codeden/contracts";

/**
 * The tracker capabilities the lifecycle triggers need (FR-L5): issues sit in status columns,
 * can block one another, and nest. The editor branches on these flags, never on the tracker's
 * kind (FR-S2).
 */
export interface LifecycleCapabilities {
  statusColumns: boolean;
  dependencies: boolean;
  hierarchy: boolean;
}

/**
 * Each tracker's lifecycle capabilities, as the server's `TrackerCapabilities` declare them
 * (`GITHUB_CAPABILITIES`, `ITSAPLAN_CAPABILITIES`). The server does not send them to the web yet,
 * so they are mirrored here; keep the two in step.
 */
const TRACKER_LIFECYCLE: Record<TrackerKind, LifecycleCapabilities> = {
  github: { statusColumns: false, dependencies: false, hierarchy: false },
  itsaplan: { statusColumns: true, dependencies: true, hierarchy: true },
};

const NONE: LifecycleCapabilities = { statusColumns: false, dependencies: false, hierarchy: false };

/** The project's tracker's lifecycle capabilities; none for a project without a tracker. */
export function lifecycleCapabilities(tracker: ProjectTracker): LifecycleCapabilities {
  return tracker ? TRACKER_LIFECYCLE[tracker.kind] : NONE;
}

/** The capability each lifecycle event is derived from; other events need none. */
const NEEDS: Partial<Record<AutomationEventName, keyof LifecycleCapabilities>> = {
  "issue.status_changed": "statusColumns",
  "issue.unblocked": "dependencies",
  "issue.children_completed": "hierarchy",
};

export function isLifecycleEvent(event: AutomationEventName): boolean {
  return event in NEEDS;
}

/**
 * Whether the trigger editor offers an event: `available` as usual, `unavailable` (the
 * automation's one project's tracker never derives it), or `where_supported` (an all-projects
 * automation: it fires only in the projects whose tracker supports it).
 */
export type EventAvailability = "available" | "unavailable" | "where_supported";

export function eventAvailability(
  event: AutomationEventName,
  target: "project" | "all_projects",
  capabilities: LifecycleCapabilities,
): EventAvailability {
  const need = NEEDS[event];
  if (!need) return "available";
  if (target === "all_projects") return "where_supported";
  return capabilities[need] ? "available" : "unavailable";
}

/** The note beside the lifecycle triggers of an all-projects automation. */
export const WHERE_SUPPORTED_NOTE =
  "Fire only in projects whose tracker has statuses, blockers and subtasks (itsaplan today).";

/** The note under a saved trigger the automation's project can't fire. */
export const UNAVAILABLE_NOTE =
  "Not available on this project's tracker: this event never happens here, so the automation won't run. Pick another event.";
