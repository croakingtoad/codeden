import type { AutomationEventName, TrackerCapabilities } from "@codeden/contracts";
import { useQuery } from "@tanstack/react-query";
import { useClient } from "@/lib/api";
import { projectTrackerKey } from "@/lib/project-tracker";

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
 * The lifecycle capabilities of the project's tracker, from the flags the server reads off its
 * adapter (`projectTrackers.get`). None without a tracker, or before the flags are known.
 */
export function lifecycleCapabilities(
  capabilities: TrackerCapabilities | null | undefined,
): LifecycleCapabilities {
  return {
    statusColumns: capabilities?.statusColumns ?? false,
    dependencies: capabilities?.dependencies ?? false,
    hierarchy: (capabilities?.hierarchy ?? 0) > 0,
  };
}

/**
 * The project's tracker capabilities, as the server reads them off the tracker's adapter.
 * `pending` until the first answer, so the editor doesn't mark a saved trigger unavailable
 * before it knows; `error` when the request failed, so the editor says so instead of reading the
 * missing flags as "supports none" (CDEN-232).
 */
export function useTrackerCapabilities(projectId: string): {
  capabilities: TrackerCapabilities | null;
  pending: boolean;
  error: Error | null;
  retry: () => void;
  retrying: boolean;
} {
  const client = useClient();
  const query = useQuery({
    queryKey: projectTrackerKey(projectId),
    queryFn: () => client.projectTrackers.get(projectId),
  });
  return {
    capabilities: query.data?.capabilities ?? null,
    pending: query.isPending,
    error: query.isError ? query.error : null,
    retry: () => void query.refetch(),
    retrying: query.isFetching,
  };
}

/** In place of the trigger editor when the project's tracker settings didn't load. */
export const TRACKER_LOAD_ERROR =
  "Couldn't load this project's tracker settings, so lifecycle triggers can't be checked right now.";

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
