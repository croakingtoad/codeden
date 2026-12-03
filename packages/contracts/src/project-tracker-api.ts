import { z } from "zod";
import { ItsaplanActsAs, Project, ProjectTracker, TrackerTypeOverrides } from "./entities/project";
import { TrackerCapabilities } from "./trackers";

/**
 * Project settings → Issue tracker (FR-U1, FR-S5, FR-S11). The itsaplan base URL is not chosen
 * here: it is always the one saved in Settings → Integrations → itsaplan (CDEN-108).
 */

/**
 * The tracker to use. For itsaplan, an option left out keeps the project's current value (or its
 * default when the project wasn't on itsaplan). `null`: no tracker.
 */
export const ProjectTrackerChoice = z
  .discriminatedUnion("kind", [
    z.object({ kind: z.literal("github") }),
    z.object({
      kind: z.literal("itsaplan"),
      /**
       * A project from `GET /api/integrations/itsaplan/projects`: its `key`, or its `ref`
       * (`<teamRef>.<key>`). A key that several teams use is refused (409
       * `itsaplan_project_ambiguous`): send the ref instead.
       */
      projectKey: z.string().trim().min(1).max(200),
      missingLabels: z.enum(["create", "skip"]).optional(),
      /**
       * The CodeDen actor the connected itsaplan agent stands for in this project: its PM (the
       * default) or the orchestrator (FR-ID2). One agent may serve several projects.
       */
      actsAs: ItsaplanActsAs.optional(),
      typeOverrides: TrackerTypeOverrides.optional(),
      workAheadOfPhase: z.boolean().optional(),
      advancePhasesAutomatically: z.boolean().optional(),
    }),
  ])
  .nullable();
export type ProjectTrackerChoice = z.infer<typeof ProjectTrackerChoice>;

/**
 * `PUT /api/projects/:id/tracker`. A change of tracker source (the kind, or itsaplan's project
 * key) drops the project's synced issues and PRs and re-imports them (FR-S11): without
 * `confirmReset: true` such a change is refused with 409 `tracker_reset_required`, so the screen
 * can show its re-import warning first and send the same request again confirmed. Other changes
 * save at once.
 */
export const SetProjectTrackerRequest = z.object({
  tracker: ProjectTrackerChoice,
  confirmReset: z.boolean().default(false),
});
export type SetProjectTrackerRequest = z.infer<typeof SetProjectTrackerRequest>;

/** Why a configured tracker can't be used right now. */
export const TrackerUnavailableReason = z.enum([
  /** This CodeDen has no adapter for the tracker kind. */
  "adapter_missing",
  /**
   * Settings → Integrations → itsaplan has no URL or no key, or itsaplan rejected the saved key
   * (wrong, revoked, or refused access to the projects) when CodeDen checked the project.
   */
  "itsaplan_not_connected",
  /** The project's itsaplan URL isn't the connected one, so no key is sent to it. */
  "itsaplan_url_mismatch",
  /**
   * The tracker names its project by a bare key that several of the account's teams now use, so
   * itsaplan can't tell which project is meant: pick it again by its ref (`<team>.<key>`).
   */
  "itsaplan_project_ambiguous",
  /**
   * itsaplan answered the check of the project (its project list) with something CodeDen can't
   * read, so it couldn't confirm the project is usable (CDEN-125).
   */
  "itsaplan_unreadable",
]);
export type TrackerUnavailableReason = z.infer<typeof TrackerUnavailableReason>;

/**
 * Whether the project's issues can come in: `none` (no tracker), `ready`, or `unavailable` with
 * the reason, so a configured but unusable tracker isn't shown as an empty project.
 */
export const TrackerAvailability = z.discriminatedUnion("state", [
  z.object({ state: z.literal("none") }),
  z.object({ state: z.literal("ready") }),
  z.object({
    state: z.literal("unavailable"),
    reason: TrackerUnavailableReason,
    message: z.string(),
  }),
]);
export type TrackerAvailability = z.infer<typeof TrackerAvailability>;

/** `GET /api/projects/:id/tracker`. */
export const ProjectTrackerResponse = z.object({
  tracker: ProjectTracker,
  availability: TrackerAvailability,
  /**
   * What the project's tracker supports, from its adapter; `null` without a tracker or when its
   * adapter isn't loaded. Optional, so answers from servers that predate it still parse (as none).
   */
  capabilities: TrackerCapabilities.nullish(),
});
export type ProjectTrackerResponse = z.infer<typeof ProjectTrackerResponse>;

/** `PUT /api/projects/:id/tracker`: the saved project, and whether its issues were reset. */
export const SetProjectTrackerResponse = ProjectTrackerResponse.extend({
  project: Project,
  reset: z.boolean(),
});
export type SetProjectTrackerResponse = z.infer<typeof SetProjectTrackerResponse>;

/** A project the saved itsaplan key can see, for the project key picker. */
export const ItsaplanProjectSummary = z.object({
  key: z.string(),
  /** `<teamRef>.<key>`: keys are unique per team only. */
  ref: z.string(),
  name: z.string(),
  teamName: z.string(),
});
export type ItsaplanProjectSummary = z.infer<typeof ItsaplanProjectSummary>;

/** `GET /api/integrations/itsaplan/projects`, through the saved key and URL. */
export const ItsaplanProjectsResponse = z.object({ projects: z.array(ItsaplanProjectSummary) });
export type ItsaplanProjectsResponse = z.infer<typeof ItsaplanProjectsResponse>;
