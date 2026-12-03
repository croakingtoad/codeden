import {
  type GithubConnection,
  type GithubIssue,
  type GithubIssuesResponse,
  type GithubSyncStatus,
  type Project,
  type TrackerAvailability,
  trackerOnCodeHost,
} from "@codeden/contracts";
import { ApiRequestError } from "../http";
import type { MockWorld } from "./world";

/**
 * The mock's issues list and Sync now, answering as the server does (CDEN-121): GitHub's
 * connection and sync for GitHub Issues, the tracker's own readiness and poll for any other
 * tracker. In the mock itsaplan is always connected, so its tracker is ready.
 */

const POLL_MS = 60_000;

export function mockTrackerAvailability(tracker: Project["tracker"]): TrackerAvailability {
  return tracker ? { state: "ready" } : { state: "none" };
}

function trackerConnection(availability: TrackerAvailability): GithubConnection {
  return {
    connected: availability.state === "ready",
    source: null,
    login: null,
    message: availability.state === "unavailable" ? availability.message : null,
  };
}

export function mockTrackerIssues(
  world: MockWorld,
  github: GithubConnection,
  issues: GithubIssue[],
) {
  /** The non-GitHub trackers' own last poll, per project. */
  const trackerSync = new Map<string, GithubSyncStatus>();
  const project = (id: string): Project => {
    const found = world.snapshot.projects.find((p) => p.id === id);
    if (!found) throw new ApiRequestError(404, "not_found", "Project not found");
    return found;
  };

  return {
    list(projectId: string): GithubIssuesResponse {
      const p = project(projectId);
      const own = issues.filter((i) => i.projectId === projectId);
      if (!p.tracker || trackerOnCodeHost(p.tracker)) {
        return {
          connection: github,
          sync: null,
          issues: own,
          ...(p.tracker ? { availability: mockTrackerAvailability(p.tracker) } : {}),
        };
      }
      const availability = mockTrackerAvailability(p.tracker);
      return {
        connection: trackerConnection(availability),
        sync: trackerSync.get(projectId) ?? null,
        issues: own,
        availability,
      };
    },
    sync(projectId: string): GithubSyncStatus {
      const p = project(projectId);
      if (!p.tracker && p.kind !== "github") {
        throw new ApiRequestError(409, "not_a_github_project", "This project has no GitHub remote");
      }
      const status: GithubSyncStatus = {
        projectId,
        lastSyncAt: new Date().toISOString(),
        lastError: null,
        intervalMs: POLL_MS,
        nextSyncAt: new Date(Date.now() + POLL_MS).toISOString(),
      };
      if (p.tracker && !trackerOnCodeHost(p.tracker)) trackerSync.set(projectId, status);
      return status;
    },
  };
}
