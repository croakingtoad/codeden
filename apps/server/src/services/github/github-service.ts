import {
  type CreateGithubIssueRequest,
  type GitHubRepo,
  type GithubConnection,
  type GithubIssue,
  type GithubIssueDetails,
  type GithubIssuesResponse,
  type GithubLabelRequest,
  type GithubPr,
  type GithubPrDetails,
  type GithubPrDiff,
  type GithubPrsResponse,
  type GithubSyncStatus,
  type MergePrRequest,
  type MergePrResponse,
  PrMergeState,
  type Project,
  parseGithubPrId,
  type RawEventEnvelope,
  type Session,
  type SessionGithubResponse,
  type TrackerAvailability,
  type TriageIssueRequest,
  type TriageIssueResult,
  trackerOnCodeHost,
} from "@codeden/contracts";
import type { Db } from "../../db/client";
import type { EventStore } from "../../events/store";
import type { ArtifactService } from "../artifacts";
import { badRequest, conflict, errorMessage, ServiceError } from "../errors";
import type { Exec } from "../exec";
import type { GitBroker } from "../git-broker";
import type { InboxService } from "../inbox-service";
import type { ProjectService } from "../projects/project-service";
import type { RunnerDeps } from "../runner-port";
import type { SecretStore } from "../secrets";
import type { SessionRepo } from "../sessions/repo";
import * as issues from "../trackers/github/issues";
import { GithubIssuesTracker } from "../trackers/github/tracker";
import { ItsaplanTracker } from "../trackers/itsaplan/tracker";
import { TrackerRegistry } from "../trackers/registry";
import type { IssueSerializer } from "../trackers/status-moves";
import { TrackerSync } from "../trackers/sync";
import { remoteWorkspaceFs } from "../workspace-fs/workspace-fs";
import { type AttachEvidenceInput, type AttachEvidenceResult, attachEvidence } from "./attach";
import { GithubAuth } from "./auth";
import { GithubClient } from "./client";
import { PrFollowUp } from "./follow-up";
import { PrFilesCache, readPrInfo, withoutPatch } from "./pr-files";
import {
  type CreatePullRequestInput,
  type CreatePullRequestResult,
  createPullRequest,
  type PrIssueTracker,
  refreshPr,
} from "./pull-requests";
import { PrReviewInbox } from "./review-inbox";
import { GithubStore, type IssueStateFilter } from "./store";
import { GithubSync } from "./sync";

export interface GithubServiceDeps extends RunnerDeps {
  db: Db;
  store: EventStore;
  projects: ProjectService;
  repo: SessionRepo;
  artifacts: ArtifactService;
  inbox: InboxService;
  exec: Exec;
  secrets: SecretStore;
  /** CodeDen's data directory: its credential files are never attached as evidence (§15). */
  home?: string;
  /** Brokers push credentials for runners that don't share this disk (§9.2). */
  git?: GitBroker;
  /** `fetch` for Octokit and the API base URL (tests point them at a fake GitHub). */
  fetch?: typeof fetch;
  baseUrl?: string;
  /** Poll intervals (ms): idle (default 60 s) and while a session PR is open (default 15 s). */
  idleIntervalMs?: number;
  activeIntervalMs?: number;
  /** The issue trackers (default: GitHub Issues and itsaplan). */
  trackers?: TrackerRegistry;
  /** Settings → Integrations' itsaplan URL, the only one the itsaplan key goes to (none: no requests). */
  itsaplanBaseUrl?: () => string | null;
  /** The zone itsaplan cycle dates start in (`UsageService.timezone`, CDEN-309). */
  itsaplanTimeZone?: () => string;
  /**
   * Whether a project's tracker can be used now, as `GET /api/projects/:id/tracker` reports it
   * (`ProjectTrackerService.availability`). The issues response of a tracker that isn't on the
   * code host reports it instead of GitHub's connection (CDEN-121). Default: ready.
   */
  trackerAvailability?: (project: Project) => Promise<TrackerAvailability>;
  /** The issues' status-move chain, for the merge follow-up's completion (CDEN-154). */
  serializeMoves?: IssueSerializer;
  log?: (message: string) => void;
}

const VIEWER_TTL_MS = 10 * 60_000;

/**
 * GitHub for CodeDen (§9): connection state, issue and PR sync, and the operations agents, PMs
 * and the UI share. Every method that needs GitHub takes a project id and fails with
 * `409 not_a_github_project` for local-only projects and `409 github_not_connected` without a
 * token; list reads never fail for those reasons (they return the projection and the state).
 */
export class GithubService {
  readonly auth: GithubAuth;
  readonly client: GithubClient;
  readonly data: GithubStore;
  readonly sync: GithubSync;
  readonly trackers: TrackerRegistry;
  /** Polls issues of projects whose issues `sync` doesn't poll with their PRs. */
  readonly trackerSync: TrackerSync;
  private readonly followUp: PrFollowUp;
  private readonly reviewInbox: PrReviewInbox;
  private readonly prFiles: PrFilesCache;
  private unsubscribe: (() => void) | undefined;
  private login: { value: string; token: string } | null = null;
  private viewer: { value: string | null; at: number } | null = null;

  constructor(private readonly deps: GithubServiceDeps) {
    this.auth = new GithubAuth({ exec: deps.exec, secrets: deps.secrets });
    this.client = new GithubClient({ auth: this.auth, fetch: deps.fetch, baseUrl: deps.baseUrl });
    this.data = new GithubStore(deps.db);
    this.trackers =
      deps.trackers ??
      new TrackerRegistry([
        new GithubIssuesTracker({
          client: this.client,
          store: this.data,
          events: deps.store,
          viewerLogin: () => this.viewerLogin(),
        }),
        new ItsaplanTracker({
          secrets: deps.secrets,
          savedBaseUrl: deps.itsaplanBaseUrl ?? (() => null),
          projects: () => deps.projects.list(),
          storedIssue: (projectId, number) => this.data.issue(projectId, number),
          storedIssueById: (projectId, externalId) =>
            this.data.openIssueByExternalId(projectId, externalId),
          openIssues: (projectId) => this.data.issues(projectId, "open", Number.MAX_SAFE_INTEGER),
          timeZone: deps.itsaplanTimeZone,
          log: deps.log,
        }),
      ]);
    const projects = () => deps.projects.list();
    this.trackerSync = new TrackerSync({
      trackers: this.trackers,
      store: this.data,
      events: deps.store,
      projects,
      polledElsewhere: (project) => this.sync.pollsIssuesOf(project),
      intervalMs: deps.idleIntervalMs,
      log: deps.log,
    });
    const github = this.trackers.get("github");
    this.sync = new GithubSync({
      client: this.client,
      store: this.data,
      events: deps.store,
      projects,
      issues: this.trackerSync,
      listedPulls: (projectId) =>
        github instanceof GithubIssuesTracker ? github.takeListedPulls(projectId) : [],
      idleIntervalMs: deps.idleIntervalMs,
      activeIntervalMs: deps.activeIntervalMs,
      log: deps.log,
    });
    this.followUp = new PrFollowUp({
      repo: deps.repo,
      runner: deps.runner,
      runners: deps.runners,
      inbox: deps.inbox,
      issuesOf: (projectId) => this.issueTracker(projectId),
      store: this.data,
      serialize: deps.serializeMoves,
      log: deps.log,
    });
    this.reviewInbox = new PrReviewInbox({ inbox: deps.inbox, repo: deps.repo });
    this.prFiles = new PrFilesCache(this.client);
  }

  /**
   * Follow PR events (merge follow-up, the `pr_review` inbox item) and, unless `sync: false`,
   * poll GitHub projects.
   */
  start(opts: { sync?: boolean } = {}): void {
    this.unsubscribe ??= this.deps.store.subscribe((events) => {
      this.followUp.onEvents(events);
      this.linkSoon(events);
      if (!events.some((e) => e.type.startsWith("pr."))) return;
      // After commit, never inside the store's notification.
      setImmediate(() => {
        try {
          this.reviewInbox.onEvents(events);
        } catch (error) {
          this.deps.log?.(`github: review inbox: ${errorMessage(error)}`);
        }
      });
    });
    if (opts.sync !== false) {
      this.sync.start();
      this.trackerSync.start();
    }
  }

  /**
   * A session that starts on (or moves to) the head branch of an open PR nobody owns yet gets
   * that PR at the next scheduler tick instead of waiting for the next poll.
   */
  private linkSoon(events: RawEventEnvelope[]): void {
    for (const e of events) {
      if (e.type !== "session.created" && e.type !== "session.updated") continue;
      const { session } = e.payload as { session?: Session };
      if (!session?.projectId || !session.branch || session.pr) continue;
      if (this.sync.hasUnlinkedPr(session.projectId, session.branch)) {
        this.sync.soon(session.projectId);
      }
    }
  }

  stop(): void {
    this.sync.stop();
    this.trackerSync.stop();
    this.unsubscribe?.();
    this.unsubscribe = undefined;
  }

  /** Whether GitHub is reachable with the user's `gh` login or keychain token. */
  async connection(): Promise<GithubConnection> {
    const token = await this.auth.token();
    if (!token) {
      return {
        connected: false,
        source: null,
        login: null,
        message: this.auth.lastReason() ?? "GitHub is not connected",
      };
    }
    if (this.login?.token !== token.value) {
      try {
        const login = await this.client.run(
          async (o) => (await o.rest.users.getAuthenticated()).data.login,
        );
        this.login = { value: login, token: token.value };
      } catch (error) {
        const message = error instanceof ServiceError ? error.message : errorMessage(error);
        return { connected: false, source: token.source, login: null, message };
      }
    }
    return {
      connected: true,
      source: token.source,
      login: this.login?.value ?? null,
      message: null,
    };
  }

  /**
   * The login of the account CodeDen uses on GitHub; null when unknown. Cached for ten minutes,
   * and a failure only briefly, so trust comes back as soon as GitHub does.
   */
  async viewerLogin(): Promise<string | null> {
    if (this.viewer && Date.now() - this.viewer.at < VIEWER_TTL_MS) return this.viewer.value;
    const value = await this.connection()
      .then((c) => c.login)
      .catch(() => null);
    this.viewer = { value, at: value ? Date.now() : Date.now() - VIEWER_TTL_MS + 30_000 };
    return value;
  }

  // ------------------------------------------------------------ issues (PM tools, UI)

  /** Issues from the projection (synced in the background); `labels` must all match. */
  async listIssues(
    projectId: string,
    opts: { state?: IssueStateFilter; labels?: string[]; limit?: number } = {},
  ): Promise<GithubIssue[]> {
    this.githubRepo(projectId);
    const all = this.data.issues(
      projectId,
      opts.state ?? "open",
      opts.labels?.length ? 500 : (opts.limit ?? 100),
    );
    const wanted = opts.labels ?? [];
    return all.filter((i) => wanted.every((l) => i.labels.includes(l))).slice(0, opts.limit ?? 100);
  }

  /** One issue, fresh from GitHub, with its latest comments. */
  getIssue(projectId: string, number: number): Promise<GithubIssueDetails> {
    return issues.getIssueDetails(this.issueDeps(), projectId, this.githubRepo(projectId), number);
  }

  triageIssue(
    projectId: string,
    number: number,
    req: TriageIssueRequest,
  ): Promise<TriageIssueResult> {
    return issues.triageIssue(this.issueDeps(), projectId, this.githubRepo(projectId), number, req);
  }

  createIssue(projectId: string, req: CreateGithubIssueRequest): Promise<GithubIssue> {
    return issues.createIssue(this.issueDeps(), projectId, this.githubRepo(projectId), req);
  }

  commentOnIssue(
    projectId: string,
    number: number,
    body: string,
  ): Promise<{ id: number; url: string }> {
    return issues.commentOnIssue(this.issueDeps(), this.githubRepo(projectId), number, body);
  }

  labelIssue(projectId: string, number: number, req: GithubLabelRequest): Promise<GithubIssue> {
    return issues.labelIssue(this.issueDeps(), projectId, this.githubRepo(projectId), number, req);
  }

  // ------------------------------------------------------------ pull requests

  listPrs(projectId: string, state: IssueStateFilter = "open", limit = 100): GithubPr[] {
    this.githubRepo(projectId);
    return this.data.prs(projectId, state, limit);
  }

  /** A PR's state, checks, reviews and mergeability; re-read from GitHub unless `cached`. */
  async getPrStatus(
    projectId: string,
    number: number,
    opts: { cached?: boolean } = {},
  ): Promise<GithubPr> {
    const repo = this.githubRepo(projectId);
    const cached = this.data.pr(projectId, number);
    if (opts.cached && cached) return cached;
    return refreshPr(this.prDeps(), projectId, repo, number);
  }

  /** `/api/prs/:id`: status plus body, size and every changed file (without patches). */
  async getPrDetails(prId: string): Promise<GithubPrDetails> {
    const { projectId, number } = this.parsePrId(prId);
    const repo = this.githubRepo(projectId);
    const pr = await refreshPr(this.prDeps(), projectId, repo, number);
    const [info, files] = await Promise.all([
      readPrInfo(this.client, repo, number),
      this.prFiles.get(repo, number, pr),
    ]);
    return {
      ...pr,
      body: info.body,
      additions: info.additions,
      deletions: info.deletions,
      changedFiles: info.changedFiles,
      mergeState: PrMergeState.parse(info.mergeableState),
      files: files.map(withoutPatch),
    };
  }

  /** `/api/prs/:id/diff`: every changed file with its patch, at the PR's current head. */
  async getPrDiff(prId: string): Promise<GithubPrDiff> {
    const { projectId, number } = this.parsePrId(prId);
    const repo = this.githubRepo(projectId);
    const info = await readPrInfo(this.client, repo, number);
    const files = await this.prFiles.get(repo, number, info);
    return { headSha: info.headSha, changedFiles: info.changedFiles, files };
  }

  /** Merge a PR (squash by default); the merge follow-up runs from the `pr.merged` event. */
  async mergePr(prId: string, req: MergePrRequest): Promise<MergePrResponse> {
    const { projectId, number } = this.parsePrId(prId);
    const repo = this.githubRepo(projectId);
    const res = await this.client.run((octokit) =>
      octokit.rest.pulls.merge({
        owner: repo.owner,
        repo: repo.repo,
        pull_number: number,
        merge_method: req.method,
        ...(req.sha ? { sha: req.sha } : {}),
        ...(req.commitTitle ? { commit_title: req.commitTitle } : {}),
        ...(req.commitMessage ? { commit_message: req.commitMessage } : {}),
      }),
    );
    await refreshPr(this.prDeps(), projectId, repo, number).catch((error: unknown) =>
      this.deps.log?.(`github: refresh after merge: ${errorMessage(error)}`),
    );
    return { merged: res.data.merged, sha: res.data.sha ?? null };
  }

  // ------------------------------------------------------------ agent tools

  /** `create_pull_request`: push the session's branch and open or update its PR. */
  async createPullRequest(
    sessionId: string,
    input: CreatePullRequestInput,
  ): Promise<CreatePullRequestResult> {
    const session = this.deps.repo.get(sessionId);
    if (session.role === "agent" && session.autonomy === "read_only") {
      throw conflict(
        "This session has read-only permissions: it cannot commit, push or open a pull request",
        "read_only",
      );
    }
    const repo = this.githubRepo(session.projectId);
    const result = await createPullRequest(
      this.prDeps(),
      session,
      repo,
      input,
      this.issueTracker(session.projectId),
    );
    if (session.projectId) this.sync.soon(session.projectId);
    return result;
  }

  /** `attach_evidence`: files to the evidence branch plus a comment on the PR or issue. */
  attachEvidence(sessionId: string, input: AttachEvidenceInput): Promise<AttachEvidenceResult> {
    const session = this.deps.repo.get(sessionId);
    return attachEvidence(
      this.client,
      this.deps.artifacts,
      session,
      this.githubRepo(session.projectId),
      input,
      { issues: this.issueTracker(session.projectId), keys: this.data },
      this.deps.home,
      remoteWorkspaceFs(this.deps, session),
    );
  }

  /** `/api/sessions/:id/github`: the session's issue and PR (projection, no network). */
  async sessionGithub(sessionId: string): Promise<SessionGithubResponse> {
    const session = this.deps.repo.get(sessionId);
    const pr =
      session.projectId && session.pr
        ? (this.data.pr(session.projectId, session.pr.number) ?? null)
        : null;
    const local = !session.projectId || this.repoOrNull(session.projectId) === null;
    const connection: GithubConnection = local
      ? {
          connected: false,
          source: null,
          login: null,
          message: "Local-only project: GitHub features are off",
        }
      : await this.connection();
    return {
      connection,
      issue: session.issue,
      pr,
      trackerIssue: this.sessionTrackerIssue(session),
    };
  }

  /**
   * The session's issue from the projection, when it is the same issue (by key): a project that
   * changed trackers may reuse the number for another issue.
   */
  private sessionTrackerIssue(session: Session): GithubIssue | null {
    if (!session.projectId || !session.issue) return null;
    const issue = this.data.issue(session.projectId, session.issue.number);
    if (!issue) return null;
    const key = session.issue.key ?? `#${session.issue.number}`;
    return issue.key === key ? issue : null;
  }

  // ------------------------------------------------------------ list responses for routes

  /**
   * The Issues tab's list; with `initiative`, only that initiative's issues (FR-L13). A tracker
   * without initiatives (GitHub, NFR-3) has none, so no issue matches one.
   */
  async issuesResponse(
    projectId: string,
    state: IssueStateFilter,
    limit: number,
    initiative?: string,
  ): Promise<GithubIssuesResponse> {
    const project = this.deps.projects.get(projectId);
    if (!this.trackers.forProject(project)) {
      const connection = this.repoOrNull(projectId)
        ? localConnection("This project has no issue tracker: issues are off")
        : localConnection();
      return { connection, sync: null, issues: [] };
    }
    const availability: TrackerAvailability = (await this.deps.trackerAvailability?.(project)) ?? {
      state: "ready",
    };
    // The tab's "Blocked by" badge names open blockers only (CDEN-175).
    const issues = this.data.withOpenBlockers(
      projectId,
      this.data.issues(projectId, state, limit, initiative),
    );
    if (trackerOnCodeHost(project.tracker)) {
      return {
        connection: await this.connection(),
        sync: this.sync.status(projectId),
        issues,
        availability,
      };
    }
    // Another tracker (itsaplan): its own state, not GitHub's, which may be signed out (CDEN-121).
    return {
      connection: trackerConnection(availability),
      sync: this.trackerSync.status(projectId),
      issues,
      availability,
    };
  }

  async prsResponse(
    projectId: string,
    state: IssueStateFilter,
    limit: number,
  ): Promise<GithubPrsResponse> {
    const project = this.deps.projects.get(projectId);
    if (project.kind !== "github") return { connection: localConnection(), sync: null, prs: [] };
    return {
      connection: await this.connection(),
      sync: this.sync.status(projectId),
      prs: this.data.prs(projectId, state, limit),
    };
  }

  /**
   * Sync a project now; errors surface (not connected, rate limited). A GitHub project polls its
   * PRs (and GitHub Issues) as before; a tracker that isn't on the code host (itsaplan) is synced
   * too, so a local folder on itsaplan can sync and a GitHub project's itsaplan issues refresh
   * (CDEN-121). A local project without such a tracker answers `409 not_a_github_project`.
   */
  async syncNow(projectId: string): Promise<void> {
    const project = this.deps.projects.get(projectId);
    const ownTracker = project.tracker !== null && !trackerOnCodeHost(project.tracker);
    if (!ownTracker) {
      this.githubRepo(projectId);
      await this.sync.syncProject(projectId);
      return;
    }
    const results = await Promise.allSettled([
      // GitHub's poll (PRs) of a GitHub project; it resolves at once for a local folder.
      this.sync.syncProject(projectId),
      this.trackerSync.syncProject(projectId),
    ]);
    const failed = results.find((r): r is PromiseRejectedResult => r.status === "rejected");
    if (failed) throw failed.reason;
  }

  /** The sync status `syncNow` answers: the tracker's own for one off the code host (CDEN-146, CDEN-121). */
  syncStatus(projectId: string): GithubSyncStatus {
    const project = this.deps.projects.get(projectId);
    return project.tracker !== null && !trackerOnCodeHost(project.tracker)
      ? this.trackerSync.status(projectId)
      : this.sync.status(projectId);
  }

  // ------------------------------------------------------------ helpers

  /** The GitHub coordinates of a project, or a 409 for local-only projects. */
  githubRepo(projectId: string | null): GitHubRepo {
    if (!projectId) throw conflict("This session has no project", "no_project");
    const project: Project = this.deps.projects.get(projectId);
    if (project.kind !== "github") {
      throw conflict(
        `${project.name} is a local-only project; GitHub features are off`,
        "not_a_github_project",
      );
    }
    return project.github;
  }

  /** The project's issue tracker (FR-S10), or null when it has none or no project exists. */
  private issueTracker(projectId: string | null): PrIssueTracker | null {
    if (!projectId) return null;
    let project: Project;
    try {
      project = this.deps.projects.get(projectId);
    } catch {
      return null;
    }
    const tracker = this.trackers.forProject(project);
    return tracker ? { project, tracker } : null;
  }

  private repoOrNull(projectId: string): GitHubRepo | null {
    try {
      return this.githubRepo(projectId);
    } catch {
      return null;
    }
  }

  private parsePrId(prId: string): { projectId: string; number: number } {
    const parsed = parseGithubPrId(prId);
    if (!parsed) throw badRequest("PR ids look like <projectId>:<number>", "invalid_pr_id");
    if (!this.data.pr(parsed.projectId, parsed.number)) {
      // Not synced yet: still allowed, the project must exist.
      this.deps.projects.get(parsed.projectId);
    }
    return parsed;
  }

  private issueDeps() {
    return { client: this.client, store: this.data, events: this.deps.store };
  }

  private prDeps() {
    const { runner, runners, repo, git } = this.deps;
    return { ...this.issueDeps(), runner, runners, repo, git };
  }
}

/** A tracker that isn't on the code host, in the connection shape of the issues response. */
function trackerConnection(availability: TrackerAvailability): GithubConnection {
  return {
    connected: availability.state === "ready",
    source: null,
    login: null,
    message: availability.state === "unavailable" ? availability.message : null,
  };
}

function localConnection(
  message = "Local-only project: GitHub features are off",
): GithubConnection {
  return { connected: false, source: null, login: null, message };
}
