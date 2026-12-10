import {
  type ItsaplanIdentity,
  type Project,
  type ProjectTracker,
  type ProjectTrackerChoice,
  type ProjectTrackerResponse,
  type SetProjectTrackerRequest,
  type SetProjectTrackerResponse,
  type TrackerAvailability,
  type TrackerCapabilities,
  type TrackerUnavailableReason,
  trackerOnCodeHost,
  trackerOptions,
} from "@codeden/contracts";
import type { Tx } from "../../events/projection-db";
import type { EventStore } from "../../events/store";
import { badRequest, conflict, errorMessage, ServiceError } from "../errors";
import type { ProjectService } from "../projects/project-service";
import {
  type ItsaplanConnection,
  ItsaplanUnreadableError,
  identityOf,
} from "./itsaplan/connection";
import { sameUrl } from "./itsaplan/tracker";
import type { TrackerRegistry } from "./registry";
import { projectSourceChanged, syncedItsaplanTeams } from "./source";

export interface ProjectTrackerDeps {
  projects: Pick<ProjectService, "get">;
  store: Pick<EventStore, "append">;
  trackers: Pick<TrackerRegistry, "get" | "forProject">;
  itsaplan: Pick<ItsaplanConnection, "status" | "test" | "projects" | "serialized">;
  /** The projection database, to read which team a bare key's synced issues came from. */
  db: Pick<Tx, "select">;
  log?: (message: string) => void;
}

/**
 * Project settings → Issue tracker (FR-U1): read and choose a project's tracker and its options.
 * A change of source (FR-S11) goes through the `project.updated` reset in the projector, and
 * only once the caller confirmed it; the itsaplan URL always comes from the saved integration.
 */
export class ProjectTrackerService {
  constructor(private readonly deps: ProjectTrackerDeps) {}

  async get(projectId: string): Promise<ProjectTrackerResponse> {
    const project = this.deps.projects.get(projectId);
    return {
      tracker: project.tracker,
      availability: await this.availability(project),
      capabilities: this.capabilities(project),
    };
  }

  /** What the project's tracker supports, from its registered adapter (FR-S2). */
  capabilities(project: Pick<Project, "tracker">): TrackerCapabilities | null {
    return this.deps.trackers.forProject(project)?.capabilities ?? null;
  }

  /**
   * Runs between itsaplan key saves: the identity and URL it reads stay the saved ones until its
   * append, and a key save after it moves the project on (CDEN-119).
   */
  set(projectId: string, req: SetProjectTrackerRequest): Promise<SetProjectTrackerResponse> {
    return this.deps.itsaplan.serialized(() => this.write(projectId, req));
  }

  private async write(
    projectId: string,
    req: SetProjectTrackerRequest,
  ): Promise<SetProjectTrackerResponse> {
    const tracker = await this.build(this.deps.projects.get(projectId), req.tracker);
    // Read again after the itsaplan requests, so a concurrent edit of the project isn't undone.
    const current = this.deps.projects.get(projectId);
    const next = { ...current, tracker, updatedAt: new Date().toISOString() } as Project;
    const reset = projectSourceChanged(current, next, () =>
      syncedItsaplanTeams(this.deps.db, projectId),
    );
    if (reset && !req.confirmReset) {
      throw conflict(
        "Changing the issue tracker re-imports this project's issues: confirm to continue",
        "tracker_reset_required",
      );
    }
    this.deps.store.append([
      { type: "project.updated", sessionId: null, payload: { project: next } },
    ]);
    return {
      project: next,
      tracker,
      reset,
      availability: await this.availability(next),
      capabilities: this.capabilities(next),
    };
  }

  /**
   * Whether the project's tracker can be used now. Only a tracker saved by a bare itsaplan key
   * sends a request (the project list), to catch a key another team started using (CDEN-117).
   */
  availability(project: Project): Promise<TrackerAvailability> {
    return this.check(project, true);
  }

  /**
   * `availability` for the issues list: the same local checks without the bare-key project-list
   * request, so the list never waits on itsaplan for data CodeDen already holds (CDEN-136).
   */
  issuesAvailability(project: Project): Promise<TrackerAvailability> {
    return this.check(project, false);
  }

  private async check(project: Project, sharedKeyCheck: boolean): Promise<TrackerAvailability> {
    const tracker = project.tracker;
    if (!tracker) return { state: "none" };
    if (!this.deps.trackers.get(tracker.kind)) {
      return unavailable(
        "adapter_missing",
        `This CodeDen can't read ${tracker.kind} issues: its adapter isn't loaded`,
      );
    }
    if (tracker.kind === "itsaplan") {
      const { baseUrl, keySet } = await this.deps.itsaplan.status();
      if (!baseUrl || !keySet) {
        return unavailable(
          "itsaplan_not_connected",
          "itsaplan is not connected. Connect it in Settings → Integrations.",
        );
      }
      if (!sameUrl(baseUrl, tracker.baseUrl)) {
        return unavailable(
          "itsaplan_url_mismatch",
          `This project's itsaplan URL ${tracker.baseUrl} is not the one connected in Settings → Integrations (${baseUrl})`,
        );
      }
      if (sharedKeyCheck && !tracker.projectRef) {
        const refs = await this.sharedKeyRefs(tracker.projectKey);
        if (!Array.isArray(refs)) return refs;
        if (refs.length > 1) {
          return unavailable(
            "itsaplan_project_ambiguous",
            `Several itsaplan teams now have a project ${tracker.projectKey}: pick this project again as one of ${refs.join(", ")}`,
          );
        }
      }
    }
    return { state: "ready" };
  }

  /**
   * The refs of the visible projects with this key. An outage (unreachable, 5xx, rate limit)
   * reads as none, not proven ambiguous: whether itsaplan answers is the sync's to report. A key
   * itsaplan rejects or an answer CodeDen can't read is not a check that passed, so it comes back
   * as the tracker's unavailability (CDEN-125). Every failure is logged.
   */
  private async sharedKeyRefs(key: string): Promise<string[] | TrackerAvailability> {
    try {
      const visible = await this.deps.itsaplan.projects();
      return visible.filter((p) => p.key === key).map((p) => p.ref);
    } catch (error) {
      this.deps.log?.(`itsaplan: checking who uses project key ${key}: ${errorMessage(error)}`);
      return unusableKey(error) ?? [];
    }
  }

  private async build(current: Project, choice: ProjectTrackerChoice): Promise<ProjectTracker> {
    if (!choice) return null;
    if (trackerOnCodeHost(choice)) {
      if (current.kind !== "github") {
        throw badRequest(
          "GitHub Issues needs a GitHub project: this folder has no GitHub remote",
          "tracker_needs_github",
        );
      }
      return { kind: "github" };
    }
    const { baseUrl, keySet } = await this.deps.itsaplan.status();
    if (!baseUrl || !keySet) {
      throw new ServiceError(
        409,
        "itsaplan_not_connected",
        "itsaplan is not connected. Connect it in Settings → Integrations first.",
      );
    }
    const before = current.tracker?.kind === "itsaplan" ? current.tracker : null;
    const picked = await this.resolve(choice.projectKey);
    const options = trackerOptions(current.tracker);
    return {
      kind: "itsaplan",
      baseUrl,
      projectKey: picked.projectKey,
      ...(picked.projectRef && { projectRef: picked.projectRef }),
      identity: {
        ...(await this.savedIdentity()),
        actsAs: choice.actsAs ?? before?.identity.actsAs ?? "pm",
      },
      missingLabels: choice.missingLabels ?? options.missingLabels,
      typeOverrides: choice.typeOverrides ?? options.typeOverrides,
      workAheadOfPhase: choice.workAheadOfPhase ?? options.workAheadOfPhase,
      advancePhasesAutomatically:
        choice.advancePhasesAutomatically ?? options.advancePhasesAutomatically,
    };
  }

  /**
   * The itsaplan project a key or ref names, among those the saved key can see (checked on every
   * save, so a key that became shared is caught). The ref is kept only when several teams use
   * the key: a unique key stays bare, so trackers saved before refs keep their source (FR-S11).
   */
  private async resolve(keyOrRef: string): Promise<{ projectKey: string; projectRef?: string }> {
    const visible = await this.deps.itsaplan.projects();
    const matches = visible.filter((p) => p.ref === keyOrRef || p.key === keyOrRef);
    const [picked] = matches;
    if (!picked) {
      throw new ServiceError(
        422,
        "itsaplan_project_not_found",
        `The connected itsaplan account can't see a project ${keyOrRef}`,
      );
    }
    if (matches.length > 1) {
      throw conflict(
        `Several itsaplan teams have a project ${keyOrRef}: pick one of ${matches.map((p) => p.ref).join(", ")}`,
        "itsaplan_project_ambiguous",
      );
    }
    const shared = visible.filter((p) => p.key === picked.key).length > 1;
    return shared ? { projectKey: picked.key, projectRef: picked.ref } : { projectKey: picked.key };
  }

  /**
   * The account of the saved key, read on every save: every write goes out with that key, so it
   * is the author CodeDen must recognise as itself (FR-ID3), even after the key was replaced.
   */
  private async savedIdentity(): Promise<Omit<ItsaplanIdentity, "actsAs">> {
    return identityOf(await this.deps.itsaplan.test({}));
  }
}

/**
 * The tracker's unavailability when the project list failed because of the saved key (401, 403)
 * or an answer that doesn't parse; null for an outage, which proves nothing about the project.
 */
function unusableKey(error: unknown): TrackerAvailability | null {
  if (error instanceof ItsaplanUnreadableError) {
    return unavailable(
      "itsaplan_unreadable",
      "itsaplan's project list answer was not understood, so CodeDen couldn't check this project",
    );
  }
  if (!(error instanceof ServiceError)) return null;
  if (error.code === "itsaplan_unauthorized" || error.code === "itsaplan_not_connected") {
    return unavailable(
      "itsaplan_not_connected",
      "itsaplan rejected the saved API key: it is wrong or was revoked. Reconnect itsaplan in Settings → Integrations.",
    );
  }
  if (error.code === "itsaplan_forbidden") {
    return unavailable(
      "itsaplan_not_connected",
      "itsaplan refused the saved API key access to its projects. Reconnect itsaplan in Settings → Integrations with a key that can read them.",
    );
  }
  return null;
}

function unavailable(reason: TrackerUnavailableReason, message: string): TrackerAvailability {
  return { state: "unavailable", reason, message };
}
