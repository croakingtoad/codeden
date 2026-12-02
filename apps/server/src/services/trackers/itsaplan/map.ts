import type { TrackerIssue, TrackerIssueStateReason, TrackerIssueType } from "@codeden/contracts";
import type { ItsaplanClient } from "./client";

/** How itsaplan issues map onto `TrackerIssue` (plan §5.1, FR-I2). */

/** A column's lifecycle state; columns are picked by this, never by name. */
export type ItsaplanStateType = "backlog" | "unstarted" | "started" | "completed" | "canceled";

/**
 * An issue as `GET /projects/:key/issues` lists it or `GET /issues/:id` returns it. Only the
 * detail carries `description`. itsaplan issues have no creator column: the creator is the
 * actor of the issue's `created` history entry, passed to `toTrackerIssue` separately.
 */
export interface ItsaplanIssue {
  id: number;
  sequenceNumber: number;
  identifier: string;
  title: string;
  description?: string | null;
  columnId: number;
  typeId: number | null;
  labelIds: number[];
  createdAt: string;
  updatedAt: string;
  statusSince: string;
  /** Set while the issue is archived: off the board, so CodeDen treats it as closed. */
  archivedAt?: string | null;
}

/** The parts of `GET /projects/:key` the mapping reads. */
export interface ItsaplanProject {
  project: { id: number; key: string; teamRef: string };
  columns: Array<{ id: number; name: string; stateType: ItsaplanStateType }>;
  issueTypes: Array<{ id: number; name: string }>;
  labels: Array<{ id: number; name: string }>;
  assignees: Array<{ userId: string; username: string }>;
}

/** Default type for an itsaplan type name (lowercased); unknown names map to null. */
const TYPE_BY_NAME: Record<string, TrackerIssueType> = {
  feature: "feature",
  story: "feature",
  bug: "bug",
  task: "task",
  chore: "chore",
  "tech debt": "chore",
  docs: "docs",
  documentation: "docs",
};

/** The project's columns, types, labels and users, by id and by name. */
export class ItsaplanProjectMap {
  readonly columns: Map<number, ItsaplanProject["columns"][number]>;
  readonly typeNames: Map<number, string>;
  readonly labelNames: Map<number, string>;
  readonly labelIdsByName: Map<string, number>;
  readonly usernames: Map<string, string>;

  constructor(readonly raw: ItsaplanProject) {
    this.columns = new Map(raw.columns.map((c) => [c.id, c]));
    this.typeNames = new Map(raw.issueTypes.map((t) => [t.id, t.name]));
    this.labelNames = new Map(raw.labels.map((l) => [l.id, l.name]));
    this.labelIdsByName = new Map(raw.labels.map((l) => [l.name, l.id]));
    this.usernames = new Map(raw.assignees.map((a) => [a.userId, a.username]));
  }

  /** Label ids for names; names the project doesn't have are left out (`missing` lists them). */
  labelIds(names: string[]): { ids: number[]; missing: string[] } {
    const ids: number[] = [];
    const missing: string[] = [];
    for (const name of names) {
      const id = this.labelIdsByName.get(name);
      if (id === undefined) missing.push(name);
      else ids.push(id);
    }
    return { ids, missing };
  }
}

/** Reads `GET /projects/:key` once and keeps it until `invalidate()` (e.g. after a label is created). */
export class ItsaplanProjectCache {
  private pending: Promise<ItsaplanProjectMap> | null = null;

  constructor(
    private readonly client: Pick<ItsaplanClient, "get">,
    private readonly projectKey: string,
  ) {}

  get(): Promise<ItsaplanProjectMap> {
    this.pending ??= this.client
      .get<ItsaplanProject>(`/projects/${encodeURIComponent(this.projectKey)}`)
      .then((raw) => new ItsaplanProjectMap(raw))
      .catch((error: unknown) => {
        this.pending = null;
        throw error;
      });
    return this.pending;
  }

  invalidate(): void {
    this.pending = null;
  }
}

export interface MapContext {
  projectId: string;
  project: ItsaplanProjectMap;
  /** itsaplan's web origin, e.g. `https://plan.example.com` (the issue page is `/<team>/issue/<KEY-N>`). */
  webBaseUrl: string;
  /** Per-project overrides: itsaplan type name → CodeDen type, ahead of the defaults. */
  typeOverrides?: Record<string, TrackerIssueType>;
}

export interface MapExtras {
  /** The actor of the issue's `created` history entry. */
  creatorUserId?: string | null;
  /** The comment count, where the caller knows it (the issue payloads don't carry one). */
  comments?: number;
}

export function isClosedStateType(stateType: ItsaplanStateType | undefined): boolean {
  return stateType === "completed" || stateType === "canceled";
}

/** completed → completed, canceled → not_planned; null while open. `duplicate` comes with links (D01). */
export function stateReasonFor(
  stateType: ItsaplanStateType | undefined,
): TrackerIssueStateReason | null {
  if (stateType === "completed") return "completed";
  if (stateType === "canceled") return "not_planned";
  return null;
}

export function typeFor(
  typeName: string | null,
  overrides: Record<string, TrackerIssueType> = {},
): TrackerIssueType | null {
  if (typeName === null) return null;
  const name = typeName.toLowerCase();
  const override = Object.entries(overrides).find(([from]) => from.toLowerCase() === name);
  return override?.[1] ?? TYPE_BY_NAME[name] ?? null;
}

export function issueUrl(webBaseUrl: string, teamRef: string, identifier: string): string {
  return `${webBaseUrl.replace(/\/+$/, "")}/${encodeURIComponent(teamRef)}/issue/${encodeURIComponent(identifier)}`;
}

export function toTrackerIssue(
  raw: ItsaplanIssue,
  ctx: MapContext,
  extras: MapExtras = {},
): TrackerIssue {
  const { project } = ctx;
  const column = project.columns.get(raw.columnId);
  const doneColumn = isClosedStateType(column?.stateType);
  const archivedAt = raw.archivedAt ?? null;
  const closed = doneColumn || archivedAt !== null;
  const typeName = raw.typeId === null ? null : (project.typeNames.get(raw.typeId) ?? null);
  return {
    projectId: ctx.projectId,
    tracker: "itsaplan",
    number: raw.sequenceNumber,
    key: raw.identifier,
    externalId: String(raw.id),
    title: raw.title,
    state: closed ? "closed" : "open",
    url: issueUrl(ctx.webBaseUrl, project.raw.project.teamRef, raw.identifier),
    labels: raw.labelIds.flatMap((id) => project.labelNames.get(id) ?? []),
    author: extras.creatorUserId ? (project.usernames.get(extras.creatorUserId) ?? null) : null,
    body: raw.description ?? null,
    comments: extras.comments ?? 0,
    createdAt: raw.createdAt,
    updatedAt: raw.updatedAt,
    closedAt: doneColumn ? raw.statusSince : archivedAt,
    stateReason: stateReasonFor(column?.stateType) ?? (archivedAt ? "not_planned" : null),
    sessionIds: [],
    type: typeFor(typeName, ctx.typeOverrides),
    typeName,
    statusName: column?.name ?? null,
  };
}
