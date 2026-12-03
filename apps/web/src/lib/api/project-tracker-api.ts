import {
  type ItsaplanProjectSummary,
  ItsaplanProjectsResponse,
  ProjectTrackerResponse,
  type SetProjectTrackerRequest,
  SetProjectTrackerResponse,
} from "@codeden/contracts";
import type { Fetcher } from "./http";

/**
 * Project settings → Issue tracker (FR-U1, FR-S11): read and set a project's tracker, and list
 * the itsaplan projects the connected key can see for the project key picker.
 */
export interface ProjectTrackerApi {
  get(projectId: string): Promise<ProjectTrackerResponse>;
  /**
   * A change of source (the kind, or itsaplan's project key) is refused with 409
   * `tracker_reset_required` unless `confirmReset` is true.
   */
  set(projectId: string, req: SetProjectTrackerRequest): Promise<SetProjectTrackerResponse>;
  /** Through the key and URL saved in Settings → Integrations → itsaplan. */
  itsaplanProjects(): Promise<ItsaplanProjectSummary[]>;
}

const enc = encodeURIComponent;

export function httpProjectTrackerApi(http: Fetcher): ProjectTrackerApi {
  return {
    get: (projectId) =>
      http.get(`/projects/${enc(projectId)}/tracker`, (v) => ProjectTrackerResponse.parse(v)),
    set: (projectId, req) =>
      http.call("PUT", `/projects/${enc(projectId)}/tracker`, req, (v) =>
        SetProjectTrackerResponse.parse(v),
      ),
    itsaplanProjects: () =>
      http.get(
        "/integrations/itsaplan/projects",
        (v) => ItsaplanProjectsResponse.parse(v).projects,
      ),
  };
}
