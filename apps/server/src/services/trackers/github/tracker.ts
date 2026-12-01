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
  TrackerCapabilities,
  TrackerCursor,
  TrackerIssueFull,
  TrackerRef,
  TrackerSyncResult,
} from "../types";
import * as issues from "./issues";
import * as people from "./people";
import { issueOf, listBaseline, listSince, maxUpdated } from "./sync";

export interface GithubIssuesTrackerDeps extends issues.IssueDeps {
  now?: () => number;
}

/** GitHub's cursor: the newest `updated_at` seen and the ETag of the listing from it. */
interface GithubCursor {
  since: string | null;
  etag: string | null;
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
  runnerClaim: false,
};

/**
 * GitHub Issues behind the tracker seam (FR-S7): the issue code that `GithubService` and
 * `GithubSync` use, with no lifecycle capabilities. A project's repository is its `github`.
 */
export class GithubIssuesTracker implements IssueTracker {
  readonly kind = "github" as const;
  readonly capabilities = GITHUB_CAPABILITIES;

  constructor(private readonly deps: GithubIssuesTrackerDeps) {}

  async sync(project: Project, cursor: TrackerCursor): Promise<TrackerSyncResult> {
    const repo = repoOf(project);
    const prev = cursor ? (JSON.parse(cursor) as GithubCursor) : null;
    if (!prev) {
      const listed = await listBaseline(this.deps.client, repo, () => this.now());
      return {
        issues: issuesOf(project.id, listed),
        cursor: JSON.stringify({ since: maxUpdated(listed, null), etag: null }),
        changed: true,
      };
    }
    const { listed, pages, etag } = await listSince(
      this.deps.client,
      repo,
      prev.since,
      prev.etag ?? undefined,
    );
    if (pages === 0) return { issues: [], cursor, changed: false };
    const since = maxUpdated(listed, prev.since);
    // As `GithubSync`: only the current cursor's single-page ETag is useful.
    const next: GithubCursor = { since, etag: since === prev.since && pages === 1 ? etag : null };
    return { issues: issuesOf(project.id, listed), cursor: JSON.stringify(next), changed: true };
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
    return listed.slice(sinceCount).map((c) => {
      const body = issues.withoutMarker(c.body ?? "");
      return {
        id: c.id,
        author: c.user?.login ?? null,
        body: body.length > issues.BODY_LIMIT ? body.slice(0, issues.BODY_LIMIT) : body,
        createdAt: c.created_at,
        url: c.html_url,
      };
    });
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

  async setStatus(project: Project, ref: TrackerRef, status: TrackerStatus): Promise<void> {
    const repo = repoOf(project);
    await this.deps.client.run((o) =>
      o.rest.issues.update({
        owner: repo.owner,
        repo: repo.repo,
        issue_number: ref.number,
        ...(status === "started"
          ? { state: "open" as const }
          : {
              state: "closed" as const,
              state_reason: status === "completed" ? "completed" : "not_planned",
            }),
      }),
    );
    await issues.project(
      this.deps,
      project.id,
      repo,
      await issues.readIssue(this.deps, repo, ref.number),
    );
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
