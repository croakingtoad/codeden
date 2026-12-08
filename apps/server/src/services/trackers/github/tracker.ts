import type {
  GitHubRepo,
  Project,
  TrackerComment,
  TrackerIssue,
  TrackerStatus,
} from "@codeden/contracts";
import { conflict } from "../../errors";
import { closingIssueNumbers } from "../../github/graphql";
import type {
  CreateTrackerIssue,
  IssueTracker,
  LabelChange,
  LabelResult,
  SetStatusOptions,
  TrackerCapabilities,
  TrackerCursor,
  TrackerIssueFull,
  TrackerRef,
  TrackerStateType,
  TrackerSyncResult,
} from "../types";
import type { RestIssue } from "./diff";
import * as issues from "./issues";
import * as people from "./people";
import { issueOf, listBaseline, listOpen, listSince, maxUpdated, RECONCILE_EVERY } from "./sync";

export interface GithubIssuesTrackerDeps extends issues.IssueDeps {
  now?: () => number;
  /** The GitHub account CodeDen signs in as (`GithubService.viewerLogin`); absent: unknown. */
  viewerLogin?: () => Promise<string | null>;
}

/** GitHub's cursor: the newest `updated_at` seen and the ETag of the listing from it. */
interface GithubCursor {
  since: string | null;
  etag: string | null;
}

/** The cursor for a listing from `since` whose single page had `etag`. */
export function githubCursor(since: string | null, etag: string | null): TrackerCursor {
  return JSON.stringify({ since, etag } satisfies GithubCursor);
}

export const GITHUB_CAPABILITIES: TrackerCapabilities = {
  labels: true,
  createLabels: true,
  stateReasons: true,
  issueTypes: false,
  hierarchy: 0,
  phases: false,
  dependencies: false,
  checklists: false,
  priority: false,
  conditionalPolling: true,
  nativePrLinking: true,
  issuesOnCodeHost: true,
  runnerClaim: false,
};

/**
 * GitHub Issues behind the tracker seam (FR-S7): the issue code that `GithubService` and
 * `TrackerSync` use, with no lifecycle capabilities. A project's repository is its `github`.
 */
export class GithubIssuesTracker implements IssueTracker {
  readonly kind = "github" as const;
  readonly capabilities = GITHUB_CAPABILITIES;

  /** PRs in each project's last issues listing, until `GithubSync` takes them. */
  private readonly listedPulls = new Map<string, RestIssue[]>();
  /** Incremental polls per project, for the open-issue reconcile. */
  private readonly polls = new Map<string, number>();

  constructor(private readonly deps: GithubIssuesTrackerDeps) {}

  /**
   * The PRs the last `sync` listed for a project (GitHub lists them with the issues), so the PR
   * poll needs no listing of its own. Each listing is handed out once.
   */
  takeListedPulls(projectId: string): RestIssue[] {
    const pulls = this.listedPulls.get(projectId) ?? [];
    this.listedPulls.delete(projectId);
    return pulls;
  }

  async sync(project: Project, cursor: TrackerCursor): Promise<TrackerSyncResult> {
    const repo = repoOf(project);
    const prev = cursor ? (JSON.parse(cursor) as GithubCursor) : null;
    this.listedPulls.delete(project.id);
    if (!prev) {
      const listed = await listBaseline(this.deps.client, repo, () => this.now());
      this.keepPulls(project.id, listed);
      return {
        issues: issuesOf(project.id, listed),
        cursor: githubCursor(maxUpdated(listed, null), null),
        changed: true,
      };
    }
    const { listed, pages, etag } = await listSince(
      this.deps.client,
      repo,
      prev.since,
      prev.etag ?? undefined,
    );
    const missed = await this.reconcile(project.id, repo, listed);
    if (pages === 0) {
      return { issues: issuesOf(project.id, missed), cursor, changed: missed.length > 0 };
    }
    this.keepPulls(project.id, listed);
    const since = maxUpdated(listed, prev.since);
    // Only the current cursor's single-page ETag is useful; a moved cursor starts fresh.
    const next = githubCursor(since, since === prev.since && pages === 1 ? etag : null);
    return { issues: issuesOf(project.id, [...listed, ...missed]), cursor: next, changed: true };
  }

  /**
   * Every `RECONCILE_EVERY` polls, the open issues the projection lacks and the `since` listing
   * did not return (CDEN-102): GitHub can index one after the cursor has moved past it. They
   * leave the cursor alone and are diffed as newly seen issues.
   */
  private async reconcile(
    projectId: string,
    repo: GitHubRepo,
    listed: RestIssue[],
  ): Promise<RestIssue[]> {
    const polls = (this.polls.get(projectId) ?? 0) + 1;
    this.polls.set(projectId, polls);
    if (polls % RECONCILE_EVERY !== 0) return [];
    const seen = new Set(listed.map((i) => i.number));
    const open = await listOpen(this.deps.client, repo);
    return open.filter(
      (i) => !i.pull_request && !seen.has(i.number) && !this.deps.store.issue(projectId, i.number),
    );
  }

  private keepPulls(projectId: string, listed: RestIssue[]): void {
    const pulls = listed.filter((i) => i.pull_request);
    if (pulls.length > 0) this.listedPulls.set(projectId, pulls);
  }

  async newComments(
    project: Project,
    issue: TrackerRef,
    sinceCount: number,
  ): Promise<TrackerComment[]> {
    const { owner, repo } = repoOf(project);
    const listed = await this.deps.client.run((o) =>
      o.paginate(o.rest.issues.listComments, {
        owner,
        repo,
        issue_number: issue.number,
        per_page: 100,
      }),
    );
    return listed.slice(sinceCount).map(issues.newComment);
  }

  async viewerLogin(_project: Project): Promise<string | null> {
    return (await this.deps.viewerLogin?.()) ?? null;
  }

  getIssue(project: Project, ref: TrackerRef): Promise<TrackerIssueFull> {
    return issues.getIssueDetails(this.deps, project.id, repoOf(project), ref.number);
  }

  async issueAuthor(project: Project, ref: TrackerRef) {
    return people.issueAuthor(this.deps.client, repoOf(project), ref.number);
  }

  async commenters(project: Project, ref: TrackerRef) {
    return people.commenters(this.deps.client, repoOf(project), ref.number, false);
  }

  createIssue(project: Project, issue: CreateTrackerIssue): Promise<TrackerIssue> {
    const { title, body, labels } = issue;
    return issues.createIssue(this.deps, project.id, repoOf(project), { title, body, labels });
  }

  async comment(project: Project, ref: TrackerRef, body: string) {
    const posted = await issues.commentOnIssue(this.deps, repoOf(project), ref.number, body);
    return { id: String(posted.id), url: posted.url };
  }

  async setLabels(
    project: Project,
    ref: TrackerRef,
    change: LabelChange,
    opts: { missing: "create" | "skip" },
  ): Promise<LabelResult> {
    const repo = repoOf(project);
    let add = change.add;
    let skipped: string[] = [];
    if (opts.missing === "skip" && add.length > 0) {
      // GitHub creates a label it lacks on `addLabels`; names match case-insensitively.
      const known = await this.deps.client.run(async (o) => {
        const labels = await o.paginate(o.rest.issues.listLabelsForRepo, {
          owner: repo.owner,
          repo: repo.repo,
          per_page: 100,
        });
        return new Set(labels.map((l) => l.name.toLowerCase()));
      });
      skipped = add.filter((l) => !known.has(l.toLowerCase()));
      add = add.filter((l) => known.has(l.toLowerCase()));
    }
    await issues.labelIssue(this.deps, project.id, repo, ref.number, {
      add,
      remove: change.remove,
    });
    return { added: add, removed: change.remove, skipped };
  }

  /**
   * Open (`unstarted`, `started`) or close (completed, or not planned) the issue. GitHub has no
   * columns: an open issue counts as any of backlog, unstarted and started for `onlyFrom`.
   */
  async setStatus(
    project: Project,
    ref: TrackerRef,
    status: TrackerStatus,
    opts: SetStatusOptions = {},
  ): Promise<boolean> {
    const repo = repoOf(project);
    const before = await issues.readIssue(this.deps, repo, ref.number);
    const open = status === "unstarted" || status === "started";
    const reason = status === "completed" ? "completed" : "not_planned";
    const current: TrackerStateType[] =
      before.state === "open"
        ? ["backlog", "unstarted", "started"]
        : [before.state_reason === "completed" ? "completed" : "canceled"];
    const already = open ? before.state === "open" : current.includes(status as TrackerStateType);
    if (already) return false;
    if (opts.onlyFrom && !current.some((t) => opts.onlyFrom?.includes(t))) return false;
    await this.deps.client.run((o) =>
      o.rest.issues.update({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: ref.number,
        ...(open ? { state: "open" as const } : { state: "closed" as const, state_reason: reason }),
      }),
    );
    await issues.project(
      this.deps,
      project.id,
      repo,
      await issues.readIssue(this.deps, repo, ref.number),
    );
    return true;
  }

  issueUrl(project: Project, ref: TrackerRef): string {
    const repo = repoOf(project);
    return `https://github.com/${repo.owner}/${repo.repo}/issues/${ref.number}`;
  }

  closingKeywordFor(ref: TrackerRef): string {
    return `Fixes #${ref.number}`;
  }

  parseClosingRefs(text: string): string[] {
    return closingIssueNumbers(text).map((n) => `#${n}`);
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}

function repoOf(project: Project): GitHubRepo {
  if (project.kind !== "github") {
    throw conflict(
      `${project.name} is a local-only project; GitHub features are off`,
      "not_a_github_project",
    );
  }
  return project.github;
}

function issuesOf(projectId: string, listed: Parameters<typeof issueOf>[1][]): TrackerIssue[] {
  return listed.filter((i) => !i.pull_request).map((i) => issueOf(projectId, i));
}
