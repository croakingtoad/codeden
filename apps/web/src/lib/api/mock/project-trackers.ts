import {
  type ItsaplanProjectSummary,
  type Project,
  type ProjectTracker,
  type TrackerCapabilities,
  type TrackerKind,
  trackerOptions,
} from "@codeden/contracts";
import type { CodeDenClient } from "../client";
import { ApiRequestError } from "../http";
import { epicsDemoOn } from "./factory-groups";
import { mockTrackerAvailability } from "./tracker-issues";
import type { MockWorld } from "./world";

const MOCK_URL = "https://plan.example.com/api";

/** Two teams use the key `WEB`: the picker shows the team ref to tell them apart. */
const MOCK_PROJECTS: ItsaplanProjectSummary[] = [
  { key: "SHOP", ref: "storefront.SHOP", name: "Storefront", teamName: "Storefront" },
  { key: "WEB", ref: "storefront.WEB", name: "Website", teamName: "Storefront" },
  { key: "WEB", ref: "ops.WEB", name: "Ops web", teamName: "Ops" },
  { key: "OPS", ref: "ops.OPS", name: "Operations", teamName: "Ops" },
];

/** What the server's adapters declare (`GITHUB_CAPABILITIES`, `ITSAPLAN_CAPABILITIES`). */
const MOCK_CAPABILITIES: Record<TrackerKind, TrackerCapabilities> = {
  github: {
    labels: true,
    createLabels: true,
    stateReasons: true,
    issueTypes: false,
    hierarchy: 0,
    phases: false,
    dependencies: false,
    checklists: false,
    priority: false,
    conditionalPolling: true,
    nativePrLinking: true,
    issuesOnCodeHost: true,
    runnerClaim: false,
  },
  itsaplan: {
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
    statusColumns: true,
    relations: true,
    documents: true,
    initiatives: true,
  },
};
/**
 * The tracker's capabilities. Under `?mock-epics` the demo factory stands in for a nesting
 * tracker whose items carry initiatives (`withPlace`), so every tracker reports them there.
 */
const capabilities = (tracker: ProjectTracker): TrackerCapabilities | null => {
  if (!tracker) return null;
  const caps = MOCK_CAPABILITIES[tracker.kind];
  return epicsDemoOn() ? { ...caps, initiatives: true } : caps;
};

const later = <T>(value: T, ms = 150): Promise<T> =>
  new Promise((resolve) => setTimeout(() => resolve(structuredClone(value)), ms));

function sourceOf(tracker: ProjectTracker): string | null {
  if (!tracker) return null;
  return tracker.kind === "itsaplan"
    ? `itsaplan ${tracker.projectRef ?? tracker.projectKey}`
    : tracker.kind;
}

const availability = mockTrackerAvailability;

/** The mock client's project tracker settings: itsaplan counts as connected at a fixed URL. */
export function mockProjectTrackerApi(world: MockWorld): Pick<CodeDenClient, "projectTrackers"> {
  const find = (id: string): Project => {
    const project = world.snapshot.projects.find((p) => p.id === id);
    if (!project) throw new ApiRequestError(404, "not_found", "Project not found");
    return project;
  };
  return {
    projectTrackers: {
      get: async (projectId) => {
        const { tracker } = find(projectId);
        return later({
          tracker,
          availability: availability(tracker),
          capabilities: capabilities(tracker),
        });
      },
      set: async (projectId, req) => {
        const current = find(projectId);
        const choice = req.tracker;
        let tracker: ProjectTracker = null;
        if (choice?.kind === "itsaplan") {
          const matches = MOCK_PROJECTS.filter(
            (p) => p.ref === choice.projectKey || p.key === choice.projectKey,
          );
          const [picked] = matches;
          if (!picked) {
            throw new ApiRequestError(
              422,
              "itsaplan_project_not_found",
              `The connected itsaplan account can't see a project ${choice.projectKey}`,
            );
          }
          if (matches.length > 1) {
            throw new ApiRequestError(
              409,
              "itsaplan_project_ambiguous",
              `Several itsaplan teams have a project ${choice.projectKey}: pick one of ${matches.map((p) => p.ref).join(", ")}`,
            );
          }
          const shared = MOCK_PROJECTS.filter((p) => p.key === picked.key).length > 1;
          const options = trackerOptions(current.tracker);
          tracker = {
            kind: "itsaplan",
            baseUrl: MOCK_URL,
            projectKey: picked.key,
            ...(shared && { projectRef: picked.ref }),
            identity: { itsaplanUserId: "user-codeden", username: "codeden", actsAs: "pm" },
            missingLabels: choice.missingLabels ?? options.missingLabels,
            typeOverrides: choice.typeOverrides ?? options.typeOverrides,
            workAheadOfPhase: choice.workAheadOfPhase ?? options.workAheadOfPhase,
            advancePhasesAutomatically:
              choice.advancePhasesAutomatically ?? options.advancePhasesAutomatically,
          };
        } else if (choice) {
          // GitHub Issues: only a project with a GitHub repository has them.
          if (current.kind === "local") {
            throw new ApiRequestError(
              400,
              "tracker_needs_github",
              "GitHub Issues needs a GitHub project: this folder has no GitHub remote",
            );
          }
          tracker = choice;
        }
        const next = sourceOf(tracker);
        const reset = next !== null && next !== sourceOf(current.tracker);
        if (reset && !req.confirmReset) {
          throw new ApiRequestError(
            409,
            "tracker_reset_required",
            "Changing the issue tracker re-imports this project's issues: confirm to continue",
          );
        }
        const project = { ...current, tracker, updatedAt: new Date().toISOString() } as Project;
        world.emitDomain({ type: "project.updated", sessionId: null, payload: { project } });
        return later({
          project,
          tracker,
          reset,
          availability: availability(tracker),
          capabilities: capabilities(tracker),
        });
      },
      itsaplanProjects: () => later(MOCK_PROJECTS),
    },
  };
}
