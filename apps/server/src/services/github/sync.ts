import {
  GithubPr,
  type GithubSyncStatus,
  type NewEvent,
  type Project,
  trackerOnCodeHost,
} from "@codeden/contracts";
import type { EventStore } from "../../events/store";
import { errorMessage } from "../errors";
import type { RestIssue } from "../trackers/github/diff";
import { fillNewComments, unapplied } from "../trackers/github/issues";
import { listBaseline, listSince, maxUpdated } from "../trackers/github/sync";
import { githubCursor } from "../trackers/github/tracker";
import { projectResetKey } from "../trackers/source";
import type { IssuePoll, TrackerSync } from "../trackers/sync";
import { type GithubClient, GithubNotConnectedError, GithubRateLimitError } from "./client";
import { diffPr } from "./diff";
import { fetchPullRequests, type GqlPullRequest, toGithubPr } from "./graphql";
import { type ListedPull, listPullsBaseline, listPullsSince } from "./pulls-listing";
import type { GithubStore, SyncState } from "./store";

export interface GithubSyncDeps {
  client: GithubClient;
  store: GithubStore;
  events: EventStore;
  /** Projects to sync (only `github` projects that are not archived are used). */
  projects: () => Project[];
  /**
   * The issue loop. A project on GitHub Issues has its issues polled here, through it, in the
   * same poll as its PRs: GitHub lists both in one listing, so an idle poll stays one request.
   */
  issues?: TrackerSync;
  /** The PRs the GitHub tracker's last listing of a project returned (taken once). */
  listedPulls?: (projectId: string) => RestIssue[];
  /** Poll interval with no session PR open (default 60 s). */
  idleIntervalMs?: number;
  /** Poll interval while a session has an open PR (default 15 s). */
  activeIntervalMs?: number;
  /** How often the scheduler checks for due projects (default 5 s). */
  tickMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

interface Schedule {
  nextAt: number;
  intervalMs: number;
  failures: number;
  ticks: number;
}

const ENDED = new Set(["completed", "failed", "stopped"]);
const MAX_BACKOFF_MS = 15 * 60_000;

/**
 * Polls the pull requests of each GitHub project (§9): batched GraphQL for the PRs that changed
 * or still have pending checks. Which PRs changed comes from GitHub's issues listing (with
 * `If-None-Match`, so a 304 costs nothing): for a project on GitHub Issues it is the tracker's
 * own listing, polled first through `TrackerSync`, whose issue events go in the same append;
 * otherwise this loop lists, for the PRs only. The interval adapts: fast while a session's PR
 * is open, slow otherwise, backing off on errors.
 */
export class GithubSync {
  private timer: NodeJS.Timeout | undefined;
  private readonly schedules = new Map<string, Schedule>();
  private readonly running = new Map<string, Promise<void>>();

  constructor(private readonly deps: GithubSyncDeps) {}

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

  /** Sync one project now (joins a sync already in flight). */
  syncProject(projectId: string): Promise<void> {
    const inFlight = this.running.get(projectId);
    if (inFlight) return inFlight;
    const project = this.githubProjects().find((p) => p.id === projectId);
    if (project?.kind !== "github") return Promise.resolve();
    const run = this.runSync(project).finally(() => this.running.delete(projectId));
    this.running.set(projectId, run);
    return run;
  }

  /**
   * Poll this project at the next scheduler tick (after creating a PR, merging, ...). A project
   * that just became a GitHub project (or moved to another repository) is polled right away.
   */
  soon(projectId: string, opts: { now?: boolean } = {}): void {
    const schedule = this.schedules.get(projectId);
    if (schedule) schedule.nextAt = 0;
    if (opts.now && this.timer) setImmediate(() => this.tick());
  }

  status(projectId: string): GithubSyncStatus {
    const state = this.deps.store.syncState(projectId);
    const schedule = this.schedules.get(projectId);
    return {
      projectId,
      lastSyncAt: state.lastSyncAt,
      lastError: state.lastError,
      intervalMs: schedule?.intervalMs ?? this.idleMs(),
      nextSyncAt: schedule ? new Date(Math.max(schedule.nextAt, this.now())).toISOString() : null,
    };
  }

  private tick(): void {
    if (!this.timer) return; // stopped (the database may be closed)
    const now = this.now();
    for (const project of this.githubProjects()) {
      const schedule = this.schedule(project.id);
      if (now >= schedule.nextAt && !this.running.has(project.id)) {
        void this.syncProject(project.id).catch(() => undefined);
      }
    }
  }

  /** True when this loop polls the project's issues (with its PRs), so `TrackerSync` skips it. */
  pollsIssuesOf(project: Project): boolean {
    return project.kind === "github" && this.sharesListing(project);
  }

  /** On GitHub Issues: the tracker's issues listing is this poll's PR listing too. */
  private sharesListing(project: Project): boolean {
    return this.deps.issues !== undefined && trackerOnCodeHost(project.tracker);
  }

  private githubProjects(): Project[] {
    return this.deps.projects().filter((p) => p.kind === "github" && p.archivedAt === null);
  }

  private schedule(projectId: string): Schedule {
    let schedule = this.schedules.get(projectId);
    if (!schedule) {
      schedule = { nextAt: 0, intervalMs: this.idleMs(), failures: 0, ticks: 0 };
      this.schedules.set(projectId, schedule);
    }
    return schedule;
  }

  private async runSync(project: Project & { kind: "github" }): Promise<void> {
    const projectId = project.id;
    const repo = project.github;
    const schedule = this.schedule(projectId);
    const state = this.deps.store.syncState(projectId);
    // A reset (another repository or issue source) while this poll is in flight deletes the
    // state it started from: it then appends nothing and saves nothing, so the next poll
    // starts from scratch with a baseline.
    const resetKey = projectResetKey(project);
    const stale = () =>
      projectResetKey(this.deps.projects().find((p) => p.id === projectId)) !== resetKey;
    try {
      const issues = await this.pollIssues(project, state);
      if (issues ? issues.baseline : !state.baselineAt) {
        await this.baseline(project, state, issues, stale);
      } else await this.incremental(project, state, schedule.ticks, issues, stale);
      state.lastError = null;
      schedule.failures = 0;
      schedule.ticks++;
      schedule.intervalMs = this.hasActiveSessionPr(projectId)
        ? (this.deps.activeIntervalMs ?? 15_000)
        : this.idleMs();
      schedule.nextAt = this.now() + schedule.intervalMs;
    } catch (error) {
      schedule.failures++;
      state.lastError = errorMessage(error);
      if (error instanceof GithubRateLimitError) {
        schedule.nextAt = Math.max(error.resetAt, this.now() + 60_000);
      } else if (error instanceof GithubNotConnectedError) {
        schedule.nextAt = this.now() + 5 * 60_000;
      } else {
        const backoff = Math.min(this.idleMs() * 2 ** (schedule.failures - 1), MAX_BACKOFF_MS);
        schedule.nextAt = this.now() + backoff;
        this.deps.log?.(`github sync ${repo.owner}/${repo.repo}: ${state.lastError}`);
      }
      throw error;
    } finally {
      state.lastSyncAt = new Date(this.now()).toISOString();
      if (!stale()) this.deps.store.saveSyncState(projectId, state);
    }
  }

  /**
   * The issue half through `TrackerSync`, for a project on GitHub Issues; null when this loop
   * lists for itself. A project synced before the tracker seam keeps its cursor and ETag.
   */
  private async pollIssues(project: Project, state: SyncState): Promise<IssuePoll | null> {
    if (!this.deps.issues || !this.sharesListing(project)) return null;
    if (state.baselineAt && this.deps.store.trackerState(project.id).tracker === null) {
      const etag = state.etags[`issues?since=${state.since ?? ""}`] ?? null;
      this.deps.store.saveTrackerState(project.id, {
        tracker: "github",
        cursor: githubCursor(state.since, etag),
        baselineAt: state.baselineAt,
        lastSyncAt: state.lastSyncAt,
        lastError: null,
      });
    }
    return this.deps.issues.poll(project);
  }

  /**
   * A project whose issues live in another tracker (FR-S5) lists its PRs alone, from `GET /pulls`:
   * its poll makes no GitHub issue request. A project with no tracker keeps the issues listing.
   */
  private listsPullsOnly(project: Project): boolean {
    return project.tracker !== null && !trackerOnCodeHost(project.tracker);
  }

  /** The issues listing's PRs: the tracker's, or this loop's own listing. */
  private listedPulls(
    projectId: string,
    listed: Array<RestIssue | ListedPull> | null,
  ): Array<RestIssue | ListedPull> {
    return listed
      ? listed.filter((i) => !("title" in i) || i.pull_request) // `GET /pulls` lists PRs only
      : (this.deps.listedPulls?.(projectId) ?? []);
  }

  /** First import: open issues and PRs plus recently closed ones, as one silent event. */
  private async baseline(
    project: Project & { kind: "github" },
    state: SyncState,
    issues: IssuePoll | null,
    stale: () => boolean,
  ): Promise<void> {
    const { id: projectId, github: repo } = project;
    const now = () => this.now();
    const listed = issues
      ? null
      : this.listsPullsOnly(project)
        ? await listPullsBaseline(this.deps.client, repo, now)
        : await listBaseline(this.deps.client, repo, now);
    const pulls = this.listedPulls(projectId, listed);
    const prNodes = await fetchPullRequests(
      this.deps.client,
      repo.owner,
      repo.repo,
      pulls.map((i) => i.number),
    );
    const prs = prNodes.map(({ node }) => this.prOf(projectId, node, undefined));
    // The import itself is silent, but a PR that already belongs to a session (one started
    // on its head branch before the import) gets a `pr.updated`, so the session's PR link
    // and its review inbox item follow as they would for a PR opened later.
    const linked: NewEvent[] = prs
      .filter((pr) => pr.sessionId !== null)
      .map((pr) => ({
        type: "pr.updated",
        sessionId: pr.sessionId,
        payload: { pr, changes: ["sessionId"] },
      }));
    if (stale()) return;
    this.deps.events.append([
      {
        type: "github.synced",
        sessionId: null,
        payload: { projectId, issues: issues?.issues ?? [], prs },
      },
      ...linked,
    ]);
    const updated = [...pulls, ...(issues?.issues ?? []).map((i) => ({ updated_at: i.updatedAt }))];
    state.since = maxUpdated(listed ?? updated, state.since);
    // On GitHub's clock when possible: items created after this are new, not imported.
    state.baselineAt = state.since ?? new Date(this.now()).toISOString();
    state.etags = {};
    issues?.commit({ baselineAt: state.baselineAt });
  }

  private async incremental(
    project: Project & { kind: "github" },
    state: SyncState,
    tick: number,
    issues: IssuePoll | null,
    stale: () => boolean,
  ): Promise<void> {
    const { id: projectId, github: repo } = project;
    const events: NewEvent[] = [...(issues?.events ?? [])];
    const changedPrs = new Set<number>();
    if (issues) {
      for (const pr of this.listedPulls(projectId, null)) changedPrs.add(pr.number);
    } else {
      const pullsOnly = this.listsPullsOnly(project);
      const key = `${pullsOnly ? "pulls" : "issues"}?since=${state.since ?? ""}`;
      const list = pullsOnly ? listPullsSince : listSince;
      const { listed, pages, etag } = await list(
        this.deps.client,
        repo,
        state.since,
        state.etags[key],
      );
      if (pages > 0) {
        for (const pr of this.listedPulls(projectId, listed)) changedPrs.add(pr.number);
        const since = maxUpdated(listed, state.since);
        // Only the current cursor's single-page ETag is useful; a moved cursor starts fresh.
        state.etags = since === state.since && pages === 1 && etag ? { [key]: etag } : {};
        state.since = since;
      }
    }

    const open = this.deps.store.prs(projectId, "open");
    const refresh = new Set(changedPrs);
    const sessionBranches = this.sessionBranches(projectId);
    for (const pr of open) {
      const unsettled = pr.checks.state === "pending" || pr.mergeable === "unknown";
      // An unlinked PR whose head branch a session now works on is linked on this poll.
      const linkable = pr.sessionId === null && sessionBranches.has(pr.headBranch);
      if (unsettled || linkable || pr.sessionId !== null || tick % 4 === 0) refresh.add(pr.number);
    }
    if (refresh.size > 0) {
      const fetched = await fetchPullRequests(this.deps.client, repo.owner, repo.repo, [
        ...refresh,
      ]);
      for (const { node, viewer } of fetched) {
        const prev = this.deps.store.pr(projectId, node.number);
        const next = this.prOf(projectId, node, prev);
        events.push(...diffPr(prev, next, { importedBefore: state.baselineAt, viewer }));
      }
    }
    await fillNewComments(this.deps, repo, events);
    const fresh = unapplied(this.deps.store, events);
    // No await between the check and the append: a source change can't slip in between.
    if (stale()) return;
    if (fresh.length > 0) this.deps.events.append(fresh);
    issues?.commit();
  }

  /** Map a PR and link it to its session: kept from before, or the session on its branch. */
  private prOf(projectId: string, node: GqlPullRequest, prev: GithubPr | undefined): GithubPr {
    let sessionId = prev?.sessionId ?? null;
    if (!sessionId) {
      const owner = this.deps.store
        .projectSessions(projectId)
        .filter((s) => s.branch === node.headRefName || s.pr?.number === node.number)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt))[0];
      sessionId = owner?.id ?? null;
    }
    return GithubPr.parse(toGithubPr(projectId, node, sessionId));
  }

  /** Branches of the project's sessions (to link PRs opened on them). */
  private sessionBranches(projectId: string): Set<string> {
    const branches = new Set<string>();
    for (const s of this.deps.store.projectSessions(projectId))
      if (s.branch) branches.add(s.branch);
    return branches;
  }

  /**
   * True when an open, unlinked PR's head branch is `branch`: a session just started on it
   * and the next poll should link them.
   */
  hasUnlinkedPr(projectId: string, branch: string): boolean {
    return this.deps.store
      .prs(projectId, "open")
      .some((pr) => pr.sessionId === null && pr.headBranch === branch);
  }

  private hasActiveSessionPr(projectId: string): boolean {
    const sessions = new Map(this.deps.store.projectSessions(projectId).map((s) => [s.id, s]));
    return this.deps.store.prs(projectId, "open").some((pr) => {
      const session = pr.sessionId ? sessions.get(pr.sessionId) : undefined;
      return session !== undefined && !ENDED.has(session.status);
    });
  }

  private idleMs(): number {
    return this.deps.idleIntervalMs ?? 60_000;
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}
