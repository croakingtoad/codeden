import type {
  TrackerIssue,
  TrackerIssueLink,
  TrackerIssueLinkKind,
  TrackerPhase,
} from "@codeden/contracts";
import { ServiceError } from "../../errors";
import { sortKeys } from "../lifecycle-projection";
import type { TrackerChecklistItem, TrackerLink, TrackerRef } from "../types";
import type { ItsaplanClient } from "./client";
import type { ItsaplanProjectMap } from "./map";

/**
 * The lifecycle half of the itsaplan mapping (FR-L1, FR-L4): hierarchy, links, checklists,
 * cycles, initiative, priority and people, from an issue's detail (`GET /issues/:id`). A list row
 * has none of the links, checklists or subtasks, so these fields are only filled from a detail.
 */

/** Another issue as the detail names it (parent, subtask, link target). */
interface ItsaplanLinkedIssue {
  id: number;
  sequenceNumber: number;
  identifier: string;
  columnId?: number;
  archived?: boolean;
}

/** The parts of `GET /issues/:id` that only the detail carries. */
export interface ItsaplanDetailFields {
  parentId?: number | null;
  cycleId?: number | null;
  priority?: string | null;
  assigneeUserId?: string | null;
  delegateUserId?: string | null;
  initiative?: { id: number; title: string } | null;
  cycle?: { id: number; name: string } | null;
  parent?: ItsaplanLinkedIssue | null;
  subtasks?: ItsaplanLinkedIssue[];
  links?: Array<{
    kind: string;
    direction: "outward" | "inward";
    issue: ItsaplanLinkedIssue;
  }>;
  checklists?: Array<{
    id: number;
    items: Array<{ id: number; content: string; done: boolean }>;
  }>;
}

/** A cycle as `GET /projects/:key/cycles` lists it. */
interface ItsaplanCycle {
  id: number;
  name: string;
  startDate: string;
  endDate: string;
  /** When the cycle was finished early (endDate stays as planned); null when it wasn't. */
  completedAt?: string | null;
}

const LINK_KINDS: readonly string[] = ["blocks", "relates", "duplicates"];

/** Whether the payload is a detail (it has the detail's lists), not a list row. */
export function isDetail(raw: ItsaplanDetailFields): boolean {
  return Array.isArray(raw.links) && Array.isArray(raw.subtasks) && Array.isArray(raw.checklists);
}

/** Every link touching the issue, in its stored direction, in a stable order. */
export function linksOf(raw: ItsaplanDetailFields, key: string): TrackerIssueLink[] {
  const links = (raw.links ?? [])
    .filter((l) => LINK_KINDS.includes(l.kind))
    .map((l) => {
      const kind = l.kind as TrackerIssueLinkKind;
      return l.direction === "outward"
        ? { from: key, to: l.issue.identifier, kind }
        : { from: l.issue.identifier, to: key, kind };
    });
  const order = (l: TrackerIssueLink) => `${l.from}\u0000${l.to}\u0000${l.kind}`;
  return links.sort((a, b) => (order(a) < order(b) ? -1 : order(a) > order(b) ? 1 : 0));
}

/** A canceled issue that duplicates another (an outward `duplicates` link) closed as a duplicate. */
export function isDuplicate(raw: ItsaplanDetailFields): boolean {
  return (raw.links ?? []).some((l) => l.kind === "duplicates" && l.direction === "outward");
}

/**
 * The lifecycle fields of `TrackerIssue` from an issue's detail. `phases` maps cycle ids to the
 * project's cycles; a cycle it doesn't know keeps its name without dates.
 */
export function lifecycleFields(
  raw: ItsaplanDetailFields,
  key: string,
  project: ItsaplanProjectMap,
  phases: Map<string, TrackerPhase>,
): Partial<TrackerIssue> {
  const subtasks = raw.subtasks ?? [];
  const open = subtasks.filter((s) => {
    const column = s.columnId === undefined ? undefined : project.columns.get(s.columnId);
    const closed = column?.stateType === "completed" || column?.stateType === "canceled";
    return !s.archived && !closed;
  });
  const items = (raw.checklists ?? []).flatMap((c) => c.items);
  const links = linksOf(raw, key);
  const user = (id: string | null | undefined) => (id ? (project.usernames.get(id) ?? null) : null);
  return {
    parentKey: raw.parent?.identifier ?? null,
    childCount: subtasks.length,
    openChildCount: open.length,
    blockedBy: sortKeys(
      links.filter((l) => l.kind === "blocks" && l.to === key).map((l) => l.from),
    ),
    issueLinks: links,
    phase: phaseOf(raw, phases),
    initiative: raw.initiative?.title ?? null,
    initiativeId: raw.initiative ? String(raw.initiative.id) : null,
    priority: raw.priority ?? null,
    assignee: user(raw.assigneeUserId),
    delegate: user(raw.delegateUserId),
    checklist:
      items.length > 0 ? { done: items.filter((i) => i.done).length, total: items.length } : null,
  };
}

function phaseOf(
  raw: ItsaplanDetailFields,
  phases: Map<string, TrackerPhase>,
): TrackerPhase | null {
  const id = raw.cycle?.id ?? raw.cycleId ?? null;
  if (id === null) return null;
  const known = phases.get(String(id));
  if (known) return known;
  return { id: String(id), name: raw.cycle?.name ?? `Cycle ${id}`, startsAt: null, endsAt: null };
}

/** The checklist items, every checklist's in order (`getIssue`). */
export function checklistItemsOf(raw: ItsaplanDetailFields): TrackerChecklistItem[] {
  return (raw.checklists ?? []).flatMap((c) =>
    c.items.map((i) => ({ id: String(i.id), text: i.content, done: i.done })),
  );
}

/** The links as `getIssue` names them, from this issue's side. */
export function issueLinksOf(raw: ItsaplanDetailFields): TrackerLink[] {
  return (raw.links ?? []).flatMap((l): TrackerLink[] => {
    const key = l.issue.identifier;
    if (l.kind === "blocks")
      return [{ kind: l.direction === "outward" ? "blocks" : "blocked_by", key }];
    if (l.kind === "relates") return [{ kind: "relates", key }];
    // Only the duplicate names the issue it duplicates; the original has no word for it.
    if (l.kind === "duplicates" && l.direction === "outward") return [{ kind: "duplicates", key }];
    return [];
  });
}

export function childrenOf(raw: ItsaplanDetailFields): TrackerRef[] {
  return (raw.subtasks ?? []).map((s) => ({ number: s.sequenceNumber, key: s.identifier }));
}

/**
 * A project's cycles as phases. Read on the slower tick (`listPhases`) and again when an issue
 * names a cycle the list lacks. A project with cycles turned off has no phases; any other 403
 * (the token lacks `cycles:read`) is thrown, so the stored phases stay (CDEN-161).
 */
const CYCLES_FORBIDDEN = "itsaplan_cycles_forbidden";

export class ItsaplanCycles {
  private phases: Map<string, TrackerPhase> | null = null;

  constructor(
    private readonly client: Pick<ItsaplanClient, "get">,
    private readonly projectKey: string,
    /** The zone a cycle's calendar dates start in (`UsageService.timezone`); the system zone otherwise. */
    private readonly timeZone: () => string = systemZone,
  ) {}

  async list(): Promise<TrackerPhase[]> {
    let cycles: ItsaplanCycle[];
    try {
      cycles = await this.client.get<ItsaplanCycle[]>(
        `/projects/${encodeURIComponent(this.projectKey)}/cycles`,
      );
    } catch (error) {
      if (!(error instanceof ServiceError && error.status === 403)) throw error;
      // itsaplan answers 403 both for "Cycles are turned off for this project" and for a
      // missing permission; only the first means the project has no cycles.
      if (!/turned off/i.test(error.message)) {
        throw new ServiceError(
          403,
          CYCLES_FORBIDDEN,
          `itsaplan: cannot read the cycles of project ${this.projectKey}; the token needs the cycles:read permission (${error.message})`,
        );
      }
      cycles = [];
    }
    const zone = this.timeZone();
    const phases = cycles.map((c) => ({
      id: String(c.id),
      name: c.name,
      startsAt: dayStart(c.startDate, zone),
      endsAt: endOf(c, zone),
    }));
    this.phases = new Map(phases.map((p) => [p.id, p]));
    return phases;
  }

  /** The known cycles; read when never read or when `ids` names one the list lacks. */
  async byId(ids: Array<number | null | undefined>): Promise<Map<string, TrackerPhase>> {
    const wanted = ids.filter((id): id is number => typeof id === "number").map(String);
    if (this.phases === null || wanted.some((id) => !this.phases?.has(id))) {
      if (this.phases !== null || wanted.length > 0) {
        // Issues still sync without cycle access; the phases tick reports it.
        await this.list().catch((error: unknown) => {
          if (!(error instanceof ServiceError && error.code === CYCLES_FORBIDDEN)) throw error;
        });
      }
    }
    return this.phases ?? new Map();
  }
}

/**
 * When a cycle ends: its end date, or when it was finished early if that came first (CDEN-301),
 * so a cycle itsaplan has closed is never the current one to file into.
 */
function endOf(cycle: ItsaplanCycle, zone: string): string | null {
  const planned = dayStart(cycle.endDate, zone);
  const completed = cycle.completedAt ? dayStart(cycle.completedAt, zone) : null;
  if (completed === null) return planned;
  return planned === null || completed < planned ? completed : planned;
}

/**
 * A cycle's `YYYY-MM-DD` date as the instant that day starts in `zone` (CDEN-309), so a phase opens
 * on the user's calendar day, not at UTC midnight; full timestamps pass through.
 */
function dayStart(date: string, zone: string): string | null {
  if (/^\d{4}-\d{2}-\d{2}$/.test(date)) {
    const utc = Date.parse(`${date}T00:00:00.000Z`);
    // The zone's offset at that midnight, taken twice so a DST change the day before is respected.
    const at = utc - offsetOf(utc - offsetOf(utc, zone), zone);
    // Midnight skipped (clock jumps 00:00 -> 01:00): `at` is 23:00 the day before, so the day
    // starts where that old offset ends (CDEN-316).
    return new Date(at + offsetOf(at, zone) < utc ? utc - offsetOf(at, zone) : at).toISOString();
  }
  return Number.isNaN(Date.parse(date)) ? null : new Date(date).toISOString();
}

/** How far `zone`'s wall clock is ahead of UTC at instant `t` (ms), from its `GMT±hh:mm` name. */
function offsetOf(t: number, zone: string): number {
  const name = new Intl.DateTimeFormat("en-US", { timeZone: zone, timeZoneName: "longOffset" })
    .formatToParts(t)
    .find((part) => part.type === "timeZoneName")?.value;
  const m = /([+-])(\d{2}):(\d{2})/.exec(name ?? "");
  return m ? (m[1] === "-" ? -1 : 1) * (Number(m[2]) * 60 + Number(m[3])) * 60_000 : 0;
}

function systemZone(): string {
  return Intl.DateTimeFormat().resolvedOptions().timeZone;
}
