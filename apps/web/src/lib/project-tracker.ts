import {
  type ItsaplanProjectSummary,
  type ProjectTracker,
  type SetProjectTrackerRequest,
  type TrackerAvailability,
  TrackerIssueType,
  type TrackerTypeOverrides,
  trackerOptions,
} from "@codeden/contracts";
import { ApiRequestError } from "@/lib/api/http";
import { describeItsaplanError } from "@/lib/itsaplan-integration";

/**
 * Project settings → Issue tracker (FR-U1, FR-S11): the form's rules, kept out of the component
 * so they can be tested on their own.
 */

/** The query key of `projectTrackers.get` (the tracker, its availability and capabilities). */
export const projectTrackerKey = (projectId: string) => ["projects", projectId, "tracker"] as const;

export type TrackerKindChoice = "github" | "itsaplan" | "none";

export const ISSUE_TYPES = TrackerIssueType.options;

/** One row of the type-mapping overrides: itsaplan's type name → CodeDen's issue type. */
export interface TypeOverrideRow {
  name: string;
  type: TrackerIssueType;
}

/** What the form edits. Option fields are kept while another kind is picked, so they come back. */
export interface TrackerDraft {
  kind: TrackerKindChoice;
  /** The picked itsaplan project: its ref (`<teamRef>.<key>`), or a bare key saved earlier. */
  projectKey: string;
  missingLabels: "create" | "skip";
  overrides: TypeOverrideRow[];
  workAheadOfPhase: boolean;
  advancePhasesAutomatically: boolean;
}

export function draftFromTracker(tracker: ProjectTracker): TrackerDraft {
  const options = trackerOptions(tracker);
  return {
    kind: tracker ? tracker.kind : "none",
    projectKey: tracker?.kind === "itsaplan" ? (tracker.projectRef ?? tracker.projectKey) : "",
    missingLabels: options.missingLabels,
    overrides: Object.entries(options.typeOverrides).map(([name, type]) => ({ name, type })),
    workAheadOfPhase: options.workAheadOfPhase,
    advancePhasesAutomatically: options.advancePhasesAutomatically,
  };
}

export interface DraftProblems {
  projectKey: string | null;
  /** By row index. */
  overrides: Record<number, string>;
}

/** What stops the draft from being saved; nothing for kinds other than itsaplan. */
export function draftProblems(draft: TrackerDraft): DraftProblems {
  const problems: DraftProblems = { projectKey: null, overrides: {} };
  if (draft.kind !== "itsaplan") return problems;
  if (!draft.projectKey.trim()) problems.projectKey = "Pick the itsaplan project to work from.";
  const seen = new Set<string>();
  draft.overrides.forEach((row, i) => {
    const name = row.name.trim();
    if (!name) problems.overrides[i] = "Enter the itsaplan type name, or remove the row.";
    else if (seen.has(name)) problems.overrides[i] = `"${name}" is already mapped above.`;
    seen.add(name);
  });
  return problems;
}

export function hasProblems(problems: DraftProblems): boolean {
  return problems.projectKey !== null || Object.keys(problems.overrides).length > 0;
}

function overridesRecord(rows: TypeOverrideRow[]): TrackerTypeOverrides {
  return Object.fromEntries(rows.map((r) => [r.name.trim(), r.type]));
}

/**
 * The picker entry a saved or picked value names: the project with that ref, or the only one
 * with that bare key. Undefined when the list isn't known, the project isn't in it, or a bare
 * key is shared by several teams.
 */
export function matchProject(
  value: string,
  projects: ItsaplanProjectSummary[],
): ItsaplanProjectSummary | undefined {
  const v = value.trim();
  const byRef = projects.find((p) => p.ref === v);
  if (byRef) return byRef;
  const byKey = projects.filter((p) => p.key === v);
  return byKey.length === 1 ? byKey[0] : undefined;
}

/**
 * The project as the server stores it: the bare key when one team uses it, the ref when several
 * do (`projectRef ?? projectKey`). Without the list it is the value as typed.
 */
export function projectIdentity(value: string, projects: ItsaplanProjectSummary[]): string {
  const match = matchProject(value, projects);
  if (!match) return value.trim();
  return projects.filter((p) => p.key === match.key).length > 1 ? match.ref : match.key;
}

/**
 * The PUT body for the draft. The itsaplan project goes as its ref whenever the list knows it,
 * so a key that several teams use still names one project; the server keeps a unique key bare.
 */
export function requestFromDraft(
  draft: TrackerDraft,
  confirmReset = false,
  projects: ItsaplanProjectSummary[] = [],
): SetProjectTrackerRequest {
  if (draft.kind === "none") return { tracker: null, confirmReset };
  if (draft.kind !== "itsaplan") return { tracker: { kind: draft.kind }, confirmReset };
  return {
    tracker: {
      kind: "itsaplan",
      projectKey: matchProject(draft.projectKey, projects)?.ref ?? draft.projectKey.trim(),
      missingLabels: draft.missingLabels,
      typeOverrides: overridesRecord(draft.overrides),
      workAheadOfPhase: draft.workAheadOfPhase,
      advancePhasesAutomatically: draft.advancePhasesAutomatically,
    },
    confirmReset,
  };
}

/** Whether saving the draft would change anything that is saved now. */
export function draftChanged(
  saved: ProjectTracker,
  draft: TrackerDraft,
  projects: ItsaplanProjectSummary[] = [],
): boolean {
  const before = normalise(requestFromDraft(draftFromTracker(saved)).tracker, projects);
  const after = normalise(requestFromDraft(draft).tracker, projects);
  return JSON.stringify(before) !== JSON.stringify(after);
}

function normalise(
  choice: SetProjectTrackerRequest["tracker"],
  projects: ItsaplanProjectSummary[],
) {
  if (choice?.kind !== "itsaplan") return choice;
  const overrides = Object.entries(choice.typeOverrides ?? {}).sort(([a], [b]) =>
    a.localeCompare(b),
  );
  return {
    ...choice,
    projectKey: projectIdentity(choice.projectKey, projects),
    typeOverrides: overrides,
  };
}

/**
 * Whether saving points the project at another issue source, which drops its synced issues and
 * re-imports them (FR-S11). The server decides (409 `tracker_reset_required`); this only lets the
 * screen say so before Save. Moving to no tracker keeps what was synced.
 */
export function draftChangesSource(
  saved: ProjectTracker,
  draft: TrackerDraft,
  projects: ItsaplanProjectSummary[] = [],
): boolean {
  if (draft.kind === "none") return false;
  if ((saved?.kind ?? "none") !== draft.kind) return true;
  if (saved?.kind !== "itsaplan") return false;
  const before = saved.projectRef ?? saved.projectKey;
  return before !== projectIdentity(draft.projectKey, projects);
}

/**
 * A project picker entry: one per project, by its ref. `shared`: another team has a project with
 * the same key, so the label shows the ref to tell them apart.
 */
export interface ItsaplanProjectOption extends ItsaplanProjectSummary {
  label: string;
  shared: boolean;
}

export function projectOptions(projects: ItsaplanProjectSummary[]): ItsaplanProjectOption[] {
  const counts = new Map<string, number>();
  for (const p of projects) counts.set(p.key, (counts.get(p.key) ?? 0) + 1);
  return projects
    .map((p) => {
      const shared = (counts.get(p.key) ?? 0) > 1;
      return { ...p, shared, label: `${p.name} · ${shared ? p.ref : p.key} · ${p.teamName}` };
    })
    .sort((a, b) => a.teamName.localeCompare(b.teamName) || a.name.localeCompare(b.name));
}

// ------------------------------------------------------------------ errors and availability

/** Where a notice should send the user to fix it. */
export type TrackerFixLink = "integrations" | null;

export interface TrackerNotice {
  code: string;
  /** Short, distinct per kind of failure. */
  title: string;
  detail: string;
  link: TrackerFixLink;
}

interface Known {
  title: string;
  detail?: string;
  link?: TrackerFixLink;
}

const KNOWN: Record<string, Known> = {
  tracker_needs_github: {
    title: "GitHub Issues needs a GitHub project",
    detail: "This folder has no GitHub remote. Pick itsaplan, or no tracker.",
  },
  itsaplan_not_connected: {
    title: "itsaplan is not connected",
    detail: "Connect itsaplan in Settings → Integrations → itsaplan first, then pick its project.",
    link: "integrations",
  },
  itsaplan_project_ambiguous: {
    title: "Several teams use this key",
  },
  itsaplan_project_not_found: {
    title: "itsaplan project not found",
    link: "integrations",
  },
  itsaplan_url_mismatch: {
    title: "itsaplan URL doesn't match",
    link: "integrations",
  },
  itsaplan_unauthorized: {
    title: "Saved itsaplan key rejected",
    detail:
      "itsaplan rejected the saved key: it is wrong or was revoked. Connect again in Settings → Integrations → itsaplan.",
    link: "integrations",
  },
  bad_request: { title: "Settings not accepted" },
  not_found: { title: "Project not found", detail: "This project no longer exists." },
};

/** An error from the tracker settings or the project list, as the screen shows it. */
export function describeTrackerError(error: unknown): TrackerNotice {
  const code = error instanceof ApiRequestError ? error.code : "unknown";
  const known = KNOWN[code];
  if (known) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      code,
      title: known.title,
      detail: known.detail ?? message,
      link: known.link ?? null,
    };
  }
  // The other itsaplan failures (unreachable, rate limited, …) read as in Integrations.
  const view = describeItsaplanError(error);
  return { code: view.code, title: view.title, detail: view.detail, link: null };
}

const REASON_TITLES: Record<string, string> = {
  adapter_missing: "Tracker not available in this CodeDen",
  itsaplan_not_connected: "itsaplan is not connected",
  itsaplan_url_mismatch: "itsaplan URL doesn't match",
  itsaplan_unreadable: "itsaplan's answer couldn't be read",
};

export interface AvailabilityView {
  tone: "ok" | "muted" | "warning";
  label: string;
  /** Unavailable only: why, in words, and where to fix it. */
  notice: TrackerNotice | null;
}

/** The status line for `GET /api/projects/:id/tracker`'s availability. */
export function availabilityView(availability: TrackerAvailability): AvailabilityView {
  switch (availability.state) {
    case "none":
      return { tone: "muted", label: "No tracker", notice: null };
    case "ready":
      return { tone: "ok", label: "Ready", notice: null };
    case "unavailable":
      return {
        tone: "warning",
        label: "Unavailable",
        notice: {
          code: availability.reason,
          title: REASON_TITLES[availability.reason] ?? "Tracker unavailable",
          detail: `${availability.message.replace(/\.?$/, ".")} Until then no issues come in, so the project shows none.`,
          link: availability.reason === "adapter_missing" ? null : "integrations",
        },
      };
  }
}

export const KIND_LABELS: Record<TrackerKindChoice, string> = {
  github: "GitHub Issues",
  itsaplan: "itsaplan",
  none: "None",
};
