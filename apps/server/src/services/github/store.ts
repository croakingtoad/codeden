import type { GithubIssue, GithubPr, Session, TrackerPhase } from "@codeden/contracts";
import { and, asc, desc, eq, inArray, isNull, or } from "drizzle-orm";
import type { Db } from "../../db/client";
import { rowToSession } from "../../db/rows";
import {
  githubPrs,
  githubSyncState,
  sessions,
  trackerIssues,
  trackerLinks,
  trackerPhases,
  trackerSyncState,
} from "../../db/schema";
import { rowToIssue, rowToPr } from "./rows";

export type IssueStateFilter = "open" | "closed" | "all";

/** Sync cursors and ETags of one project (`github_sync_state`). */
export interface SyncState {
  etags: Record<string, string>;
  since: string | null;
  baselineAt: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
}

/** Issue sync cursor of one project's tracker (`tracker_sync_state`). */
export interface TrackerSyncState {
  /** The tracker kind that wrote it; null when there is none yet. */
  tracker: string | null;
  cursor: string | null;
  baselineAt: string | null;
  lastSyncAt: string | null;
  lastError: string | null;
}

/** Reads of the GitHub projections and the operational sync state. */
export class GithubStore {
  constructor(private readonly db: Db) {}

  /**
   * The project's issues, latest first; with `initiative`, only that initiative's (by its
   * `initiativeKey`, FR-L13).
   */
  issues(
    projectId: string,
    state: IssueStateFilter = "open",
    limit = 500,
    initiative?: string,
  ): GithubIssue[] {
    const rows = this.db
      .select()
      .from(trackerIssues)
      .where(
        and(
          eq(trackerIssues.projectId, projectId),
          state === "all" ? undefined : eq(trackerIssues.state, state),
          initiative === undefined ? undefined : initiativeIs(initiative),
        ),
      )
      .orderBy(desc(trackerIssues.updatedAt))
      .limit(limit)
      .all();
    const bySession = this.sessionsByIssue(projectId);
    const phases = this.phaseMap(projectId, rows);
    return rows.map((r) => withPhase(rowToIssue(r, bySession.get(r.number) ?? []), phases));
  }

  /**
   * `issues` with each `blockedBy` cut to the blockers still open, for the Issues tab's badge
   * (CDEN-175): a `blocks` link outlives its closed blocker. A key the store lacks counts as open.
   * Only the served list is cut; the projection and every other reader keep the full list.
   */
  withOpenBlockers(projectId: string, issues: GithubIssue[]): GithubIssue[] {
    const keys = [...new Set(issues.flatMap((i) => i.blockedBy ?? []))];
    if (keys.length === 0) return issues;
    const closed = new Set(
      this.db
        .select({ key: trackerIssues.key })
        .from(trackerIssues)
        .where(
          and(
            eq(trackerIssues.projectId, projectId),
            eq(trackerIssues.state, "closed"),
            inArray(trackerIssues.key, keys),
          ),
        )
        .all()
        .map((r) => r.key),
    );
    if (closed.size === 0) return issues;
    return issues.map((i) =>
      i.blockedBy?.some((k) => closed.has(k))
        ? { ...i, blockedBy: i.blockedBy.filter((k) => !closed.has(k)) }
        : i,
    );
  }

  issue(projectId: string, number: number): GithubIssue | undefined {
    const row = this.db
      .select()
      .from(trackerIssues)
      .where(and(eq(trackerIssues.projectId, projectId), eq(trackerIssues.number, number)))
      .get();
    if (!row) return undefined;
    const issue = withPhase(
      rowToIssue(row, this.sessionsByIssue(projectId).get(number) ?? []),
      this.phaseMap(projectId, [row]),
    );
    // An issue with lifecycle fields carries its links, as its events do, so a diff sees a change.
    return row.blockedBy === null
      ? issue
      : { ...issue, issueLinks: this.links(projectId, row.key) };
  }

  /**
   * The open issue with this tracker id, read as `issue` reads it, links included, so a deletion
   * found by id diffs only its state (CDEN-282).
   */
  openIssueByExternalId(projectId: string, externalId: string): GithubIssue | undefined {
    const row = this.db
      .select({ number: trackerIssues.number })
      .from(trackerIssues)
      .where(
        and(
          eq(trackerIssues.projectId, projectId),
          eq(trackerIssues.externalId, externalId),
          eq(trackerIssues.state, "open"),
        ),
      )
      .get();
    return row ? this.issue(projectId, row.number) : undefined;
  }

  /** The links that touch an issue (`tracker_links`), in stored order. */
  links(projectId: string, key: string): NonNullable<GithubIssue["issueLinks"]> {
    return this.db
      .select()
      .from(trackerLinks)
      .where(
        and(
          eq(trackerLinks.projectId, projectId),
          or(eq(trackerLinks.fromKey, key), eq(trackerLinks.toKey, key)),
        ),
      )
      .orderBy(asc(trackerLinks.fromKey), asc(trackerLinks.toKey), asc(trackerLinks.kind))
      .all()
      .map((r) => ({ from: r.fromKey, to: r.toKey, kind: r.kind }));
  }

  /** The project's phases as the tracker last listed them, earliest first. */
  phases(projectId: string): TrackerPhase[] {
    return this.db
      .select()
      .from(trackerPhases)
      .where(eq(trackerPhases.projectId, projectId))
      .orderBy(asc(trackerPhases.startsAt), asc(trackerPhases.id))
      .all()
      .map((r) => ({ id: r.id, name: r.name, startsAt: r.startsAt, endsAt: r.endsAt }));
  }

  /** The project's phases by id, read only when one of `rows` names a phase. */
  private phaseMap(projectId: string, rows: Array<{ phase: TrackerPhase | null }>) {
    if (!rows.some((r) => r.phase)) return new Map<string, TrackerPhase>();
    return new Map(this.phases(projectId).map((p) => [p.id, p]));
  }

  /** Replace the project's phases with the tracker's current list (operational, not an event). */
  savePhases(projectId: string, phases: TrackerPhase[]): void {
    const syncedAt = new Date().toISOString();
    this.db.transaction((tx) => {
      tx.delete(trackerPhases).where(eq(trackerPhases.projectId, projectId)).run();
      if (phases.length === 0) return;
      tx.insert(trackerPhases)
        .values(phases.map((p) => ({ projectId, ...p, syncedAt })))
        .run();
    });
  }

  /** `open` includes drafts; `closed` includes merged PRs. */
  prs(projectId: string, state: IssueStateFilter = "open", limit = 500): GithubPr[] {
    const states =
      state === "open" ? ["open", "draft"] : state === "closed" ? ["closed", "merged"] : undefined;
    return this.db
      .select()
      .from(githubPrs)
      .where(
        and(
          eq(githubPrs.projectId, projectId),
          states ? inArray(githubPrs.state, states) : undefined,
        ),
      )
      .orderBy(desc(githubPrs.updatedAt))
      .limit(limit)
      .all()
      .map(rowToPr);
  }

  pr(projectId: string, number: number): GithubPr | undefined {
    const row = this.db
      .select()
      .from(githubPrs)
      .where(and(eq(githubPrs.projectId, projectId), eq(githubPrs.number, number)))
      .get();
    return row ? rowToPr(row) : undefined;
  }

  /** Project sessions, for linking PRs to sessions by head branch. */
  projectSessions(projectId: string): Session[] {
    return this.db
      .select()
      .from(sessions)
      .where(eq(sessions.projectId, projectId))
      .all()
      .map(rowToSession);
  }

  syncState(projectId: string): SyncState {
    const row = this.db
      .select()
      .from(githubSyncState)
      .where(eq(githubSyncState.projectId, projectId))
      .get();
    return {
      etags: row?.etags ?? {},
      since: row?.since ?? null,
      baselineAt: row?.baselineAt ?? null,
      lastSyncAt: row?.lastSyncAt ?? null,
      lastError: row?.lastError ?? null,
    };
  }

  saveSyncState(projectId: string, state: SyncState): void {
    const row = { projectId, ...state, updatedAt: new Date().toISOString() };
    this.db
      .insert(githubSyncState)
      .values(row)
      .onConflictDoUpdate({ target: githubSyncState.projectId, set: row })
      .run();
  }

  trackerState(projectId: string): TrackerSyncState {
    const row = this.db
      .select()
      .from(trackerSyncState)
      .where(eq(trackerSyncState.projectId, projectId))
      .get();
    return {
      tracker: row?.tracker ?? null,
      cursor: row?.cursor ?? null,
      baselineAt: row?.baselineAt ?? null,
      lastSyncAt: row?.lastSyncAt ?? null,
      lastError: row?.lastError ?? null,
    };
  }

  saveTrackerState(projectId: string, state: TrackerSyncState & { tracker: string }): void {
    const row = { projectId, ...state, updatedAt: new Date().toISOString() };
    this.db
      .insert(trackerSyncState)
      .values(row)
      .onConflictDoUpdate({ target: trackerSyncState.projectId, set: row })
      .run();
  }

  private sessionsByIssue(projectId: string): Map<number, string[]> {
    const map = new Map<number, string[]>();
    for (const s of this.projectSessions(projectId)) {
      if (!s.issue) continue;
      map.set(s.issue.number, [...(map.get(s.issue.number) ?? []), s.id]);
    }
    return map;
  }
}

/**
 * The issue with its phase's current name and dates from `tracker_phases` (CDEN-158): the row's
 * copy is from the issue's last change, so a renamed or moved cycle would read stale. The copy
 * stands when the phase is not listed (not read yet, or no longer listed).
 */
function withPhase(issue: GithubIssue, phases: Map<string, TrackerPhase>): GithubIssue {
  const current = issue.phase ? phases.get(issue.phase.id) : undefined;
  return current ? { ...issue, phase: current } : issue;
}

/** The rows of the initiative `key` names (`initiativeKey`): its id, or a title for rows without one. */
function initiativeIs(key: string) {
  const title = key.startsWith("title:") ? key.slice("title:".length) : null;
  return title === null
    ? eq(trackerIssues.initiativeId, key)
    : and(isNull(trackerIssues.initiativeId), eq(trackerIssues.initiative, title));
}
