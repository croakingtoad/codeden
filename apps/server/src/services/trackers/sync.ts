import {
  type GithubIssue,
  type GithubNewComment,
  type GithubSyncStatus,
  type NewEvent,
  type Project,
  type TrackerIssue,
  TrackerKind,
} from "@codeden/contracts";
import type { EventStore } from "../../events/store";
import { errorMessage, ServiceError } from "../errors";
import type { GithubStore } from "../github/store";
import { diffIssue } from "./github/diff";
import { isCodedenComment, unapplied } from "./github/issues";
import { blockedFirst, unblockedNotClosedLater } from "./lifecycle-projection";
import type { TrackerRegistry } from "./registry";
import { resetWatch } from "./source";
import type { IssueTracker } from "./types";

export interface TrackerSyncDeps {
  trackers: TrackerRegistry;
  store: GithubStore;
  events: EventStore;
  projects: () => Project[];
  /**
   * Projects whose issues another loop polls together with something else (GitHub projects on
   * GitHub Issues: `GithubSync` polls them with their PRs, through `poll`). This loop skips them.
   */
  polledElsewhere?: (project: Project) => boolean;
  /**
   * Whether this loop polls a tracker kind. Default: unless `CODEDEN_<KIND>_SYNC=0`
   * (`CODEDEN_ITSAPLAN_SYNC=0`), the same switch as `CODEDEN_GITHUB_SYNC=0`.
   */
  syncs?: (kind: TrackerKind) => boolean;
  /** Poll interval (default 60 s). */
  intervalMs?: number;
  /**
   * How often a tracker with phases has its phase list read again (default 15 min): the slower
   * tick of NFR-2, on top of the one cheap change check per poll.
   */
  phaseIntervalMs?: number;
  /** How often the scheduler checks for due projects (default 5 s). */
  tickMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

/** One poll's issue half, not yet appended. */
export interface IssuePoll {
  /** The first import (or the first since the issue source changed): imported silently. */
  baseline: boolean;
  /** The first import's issues. */
  issues: TrackerIssue[];
  /** The incremental poll's `issue.*` events; each `issue.commented` still lacks its comments. */
  events: NewEvent[];
  /** The project was reset (repository or issue source) while the tracker was read: drop this poll. */
  stale(): boolean;
  /** Record the poll (cursor, first-import time) once its events are appended. */
  commit(opts?: { baselineAt?: string | null }): void;
}

const MAX_BACKOFF_MS = 15 * 60_000;
const MAX_NEW_COMMENTS = 10;

/**
 * Polls each project's issue tracker (FR-S8): `tracker.sync()` from the stored cursor, then the
 * same `issue.*` events `diffIssue()` gives GitHub. The first import is one silent
 * `tracker.synced`. Errors back off exponentially up to 15 minutes.
 */
export class TrackerSync {
  private timer: NodeJS.Timeout | undefined;
  private readonly schedules = new Map<string, { nextAt: number; failures: number }>();
  private readonly running = new Map<string, Promise<void>>();
  /** When each project's phases were last read. */
  private readonly phasesAt = new Map<string, number>();

  constructor(private readonly deps: TrackerSyncDeps) {}

  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.deps.tickMs ?? 5_000);
    this.timer.unref();
    setImmediate(() => this.tick());
  }

  stop(): void {
    clearInterval(this.timer);
    this.timer = undefined;
  }

  /** Poll this project at the next scheduler tick (its tracker or source just changed). */
  soon(projectId: string): void {
    const schedule = this.schedules.get(projectId);
    if (schedule) schedule.nextAt = 0;
  }

  /** Sync one project now (joins a sync already in flight). */
  syncProject(projectId: string): Promise<void> {
    const inFlight = this.running.get(projectId);
    if (inFlight) return inFlight;
    const project = this.own().find((p) => p.id === projectId);
    if (!project) return Promise.resolve();
    const run = this.runSync(project).finally(() => this.running.delete(projectId));
    this.running.set(projectId, run);
    return run;
  }

  /**
   * The sync state of the project's tracker, in the shape GitHub's sync reports (CDEN-121). A
   * state saved for another tracker kind (before the project switched) reads as never synced.
   */
  status(projectId: string): GithubSyncStatus {
    const project = this.project(projectId);
    const tracker = project ? this.deps.trackers.forProject(project) : null;
    const state = this.deps.store.trackerState(projectId);
    const current = tracker !== null && state.tracker === tracker.kind;
    const schedule = this.schedules.get(projectId);
    return {
      projectId,
      lastSyncAt: current ? state.lastSyncAt : null,
      lastError: current ? state.lastError : null,
      intervalMs: this.deps.intervalMs ?? 60_000,
      nextSyncAt: schedule ? new Date(Math.max(schedule.nextAt, this.now())).toISOString() : null,
    };
  }

  /**
   * Read the project's tracker since its cursor and diff the issues against the projection.
   * Null when the project has no tracker CodeDen can read.
   */
  async poll(project: Project): Promise<IssuePoll | null> {
    const tracker = this.deps.trackers.forProject(project);
    if (!tracker) return null;
    const stale = resetWatch(project, () => this.project(project.id));
    const state = this.deps.store.trackerState(project.id);
    const baseline = state.tracker !== tracker.kind || !state.baselineAt;
    const result = await tracker.sync(project, baseline ? null : state.cursor);
    const events: NewEvent[] = [];
    if (!baseline) {
      const refreshed: GithubIssue[] = [];
      for (const next of result.issues) {
        const prev = this.deps.store.issue(project.id, next.number);
        // The listing overlaps the cursor, so issues already seen come back: diffing them
        // reports nothing when unchanged. Their content decides, not `updatedAt`, which GitHub
        // gives in whole seconds (a close in the same second as the stored row keeps its time)
        // and which a link or checklist change leaves alone.
        const changed = diffIssue(prev, next, { importedBefore: state.baselineAt });
        // A row stored before its stateType was (CDEN-241) is brought up to date silently: the
        // stored row with the stateType alone changed (`silentRefresh` checks it again).
        if (
          changed.length === 0 &&
          prev?.updatedAt === next.updatedAt &&
          (prev.stateType ?? null) !== (next.stateType ?? null)
        ) {
          refreshed.push({ ...prev, stateType: next.stateType ?? null });
        }
        events.push(...changed);
      }
      if (refreshed.length > 0) {
        events.unshift({
          type: "tracker.synced",
          sessionId: null,
          payload: { projectId: project.id, issues: refreshed },
        });
      }
    }
    // A reset (another repository or issue source) while the tracker was read wipes the state
    // this poll started from: its events and cursor belong to the old source.
    return {
      baseline,
      issues: baseline ? result.issues : [],
      events,
      stale,
      commit: (opts = {}) => {
        if (stale()) return;
        const newest = result.issues.reduce<string | null>(
          (max, i) => (!max || i.updatedAt > max ? i.updatedAt : max),
          null,
        );
        this.deps.store.saveTrackerState(project.id, {
          tracker: tracker.kind,
          cursor: result.cursor,
          baselineAt: baseline ? (opts.baselineAt ?? newest ?? this.isoNow()) : state.baselineAt,
          lastSyncAt: this.isoNow(),
          lastError: null,
        });
      },
    };
  }

  private tick(): void {
    if (!this.timer) return; // stopped (the database may be closed)
    // The last project on a tracker may have stopped syncing (CDEN-272): no sync drops its state.
    for (const kind of TrackerKind.options) this.deps.trackers.get(kind)?.forgetUnused?.();
    const now = this.now();
    for (const project of this.own()) {
      const schedule = this.schedule(project.id);
      if (now >= schedule.nextAt && !this.running.has(project.id)) {
        void this.syncProject(project.id).catch(() => undefined);
      }
    }
  }

  /** Projects this loop polls: a readable tracker it syncs, not archived, not polled elsewhere. */
  private own(): Project[] {
    const syncs =
      this.deps.syncs ?? ((kind) => process.env[`CODEDEN_${kind.toUpperCase()}_SYNC`] !== "0");
    return this.deps.projects().filter((p) => {
      const tracker = this.deps.trackers.forProject(p);
      return (
        p.archivedAt === null &&
        tracker !== null &&
        syncs(tracker.kind) &&
        !this.deps.polledElsewhere?.(p)
      );
    });
  }

  private schedule(projectId: string) {
    let schedule = this.schedules.get(projectId);
    if (!schedule) {
      schedule = { nextAt: 0, failures: 0 };
      this.schedules.set(projectId, schedule);
    }
    return schedule;
  }

  private async runSync(project: Project): Promise<void> {
    const schedule = this.schedule(project.id);
    const interval = this.deps.intervalMs ?? 60_000;
    const stale = resetWatch(project, () => this.project(project.id));
    try {
      const poll = await this.poll(project);
      const tracker = this.deps.trackers.forProject(project);
      if (!poll || !tracker) return;
      if (!poll.baseline) await this.fillNewComments(project, tracker, poll.events);
      let events: NewEvent[] = poll.baseline
        ? [
            {
              type: "tracker.synced",
              sessionId: null,
              payload: { projectId: project.id, issues: poll.issues },
            },
          ]
        : blockedFirst(unapplied(this.deps.store, poll.events), (p, k) =>
            this.deps.store.links(p, k),
          );
      // No await between the checks and the append: neither a source change nor a newer version
      // of an issue can slip in between.
      if (poll.stale()) return;
      if (!poll.baseline) events = silentRefresh(this.deps.store, events);
      if (events.length > 0) {
        this.deps.events.append(events, undefined, {
          keepDerived: unblockedNotClosedLater(events),
        });
      }
      poll.commit();
      schedule.failures = 0;
      schedule.nextAt = this.now() + interval;
      await this.refreshPhases(project, tracker, stale);
    } catch (error) {
      // The itsaplan key is being changed in Settings (CDEN-112): skip this round, not a failure.
      // No backoff and no lastError; a manual sync still sees the 503 to try again.
      if (error instanceof ServiceError && error.code === "itsaplan_reconnecting") {
        schedule.nextAt = this.now() + interval;
        throw error;
      }
      schedule.failures++;
      schedule.nextAt =
        this.now() + Math.min(interval * 2 ** (schedule.failures - 1), MAX_BACKOFF_MS);
      const state = this.deps.store.trackerState(project.id);
      const kind = this.deps.trackers.forProject(project)?.kind ?? state.tracker;
      if (kind) {
        // A first sync that fails is recorded too (CDEN-121): without a baseline the next poll
        // imports from scratch whatever the cursor says, so a state for this kind is safe to keep.
        const own = state.tracker === kind;
        this.deps.store.saveTrackerState(project.id, {
          tracker: kind,
          cursor: own ? state.cursor : null,
          baselineAt: own ? state.baselineAt : null,
          lastSyncAt: this.isoNow(),
          lastError: errorMessage(error),
        });
      }
      this.deps.log?.(`tracker sync ${project.name}: ${errorMessage(error)}`);
      throw error;
    }
  }

  /** Read the project's phases into `tracker_phases` when the slower tick is due (FR-L4). */
  private async refreshPhases(
    project: Project,
    tracker: IssueTracker,
    stale: () => boolean,
  ): Promise<void> {
    if (!tracker.capabilities?.phases || !tracker.listPhases) return;
    const last = this.phasesAt.get(project.id);
    if (last !== undefined && this.now() - last < (this.deps.phaseIntervalMs ?? 15 * 60_000)) {
      return;
    }
    try {
      const phases = await tracker.listPhases(project);
      if (stale()) return;
      this.deps.store.savePhases(project.id, phases);
      this.phasesAt.set(project.id, this.now());
    } catch (error) {
      // The issues synced; the stored phases stay and are read again at the next poll. The error
      // shows as the sync's last error until then, so a lost permission is not silent (CDEN-161).
      this.deps.log?.(`tracker sync ${project.name}: phases: ${errorMessage(error)}`);
      const state = this.deps.store.trackerState(project.id);
      if (state.tracker === tracker.kind) {
        this.deps.store.saveTrackerState(project.id, {
          ...state,
          tracker: tracker.kind,
          lastError: `phases: ${errorMessage(error)}`,
        });
      }
    }
  }

  /**
   * Read the new comments of each `issue.commented` (oldest first, up to 10); one that has none
   * to show becomes an `issue.updated` of the comment count, as GitHub's does.
   */
  private async fillNewComments(
    project: Project,
    tracker: IssueTracker,
    events: NewEvent[],
  ): Promise<void> {
    for (const [index, e] of events.entries()) {
      if (e.type !== "issue.commented") continue;
      const payload = e.payload as { issue: GithubIssue; comments: GithubNewComment[] };
      const prev = this.deps.store.issue(project.id, payload.issue.number);
      try {
        const listed = await tracker.newComments(project, payload.issue, prev?.comments ?? 0);
        // The adapter says which comments CodeDen wrote (itsaplan: by the mapped agent's user
        // id, FR-ID3); where it doesn't, the marker in the body does.
        payload.comments = listed
          .slice(-MAX_NEW_COMMENTS)
          .map((c) => ({ ...c, fromCodeden: c.fromCodeden ?? isCodedenComment(c.body) }));
      } catch (error) {
        this.deps.log?.(`tracker sync: comments of ${payload.issue.key}: ${errorMessage(error)}`);
      }
      if (payload.comments.length === 0) {
        events[index] = {
          type: "issue.updated",
          sessionId: e.sessionId,
          payload: { issue: payload.issue, changes: ["comments"] },
        };
      }
    }
  }

  private project(projectId: string): Project | undefined {
    return this.deps.projects().find((p) => p.id === projectId);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private isoNow(): string {
    return new Date(this.now()).toISOString();
  }
}

/**
 * The incremental poll's silent stateType refresh (CDEN-241), made against the rows as stored
 * now (CDEN-261): an issue stored again at another version since the poll read it is left alone
 * (the next poll diffs that version), and the others take the stored row with only the stateType
 * changed, so nothing the refresh doesn't report is overwritten. Call right before appending,
 * with no await in between, as `unapplied`.
 */
export function silentRefresh(store: Pick<GithubStore, "issue">, events: NewEvent[]): NewEvent[] {
  return events.flatMap((e): NewEvent[] => {
    if (e.type !== "tracker.synced") return [e];
    const payload = e.payload as { projectId: string; issues: GithubIssue[] };
    const issues = payload.issues.flatMap((issue) => {
      const stored = store.issue(payload.projectId, issue.number);
      if (!stored || stored.updatedAt !== issue.updatedAt) return [];
      if ((stored.stateType ?? null) === (issue.stateType ?? null)) return [];
      return [{ ...stored, stateType: issue.stateType ?? null }];
    });
    return issues.length > 0 ? [{ ...e, payload: { ...payload, issues } }] : [];
  });
}
