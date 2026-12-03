import type { Project, TrackerKind } from "@codeden/contracts";
import type { IssueTracker } from "./types";

/**
 * The trackers CodeDen can talk to, one per kind, and the one each project uses (its `tracker`
 * config). A project without a tracker, or whose tracker kind has no adapter here, has no issues:
 * `forProject` returns null rather than throwing, and callers skip issue work.
 */
export class TrackerRegistry {
  private readonly trackers = new Map<TrackerKind, IssueTracker>();

  constructor(trackers: IssueTracker[] = []) {
    for (const tracker of trackers) this.trackers.set(tracker.kind, tracker);
  }

  get(kind: TrackerKind): IssueTracker | null {
    return this.trackers.get(kind) ?? null;
  }

  forProject(project: Pick<Project, "tracker">): IssueTracker | null {
    return project.tracker ? this.get(project.tracker.kind) : null;
  }
}
