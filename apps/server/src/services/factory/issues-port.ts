import type { GitHubIssueRef, GithubIssue } from "@codeden/contracts";
import type { GithubService } from "../github/github-service";
import * as people from "../trackers/github/people";
import type { Commenter, IssueAuthor } from "../trackers/types";

/**
 * What the factory needs from a project's issue tracker (§9): issues, labels, comments and the
 * people behind them, as a port so tests can run the loop against a scripted tracker.
 * `GithubFactoryIssues` implements it over `GithubService`.
 */
export interface FactoryIssues {
  /** The login of the account CodeDen uses on GitHub (always trusted); null when unknown. */
  viewerLogin(): Promise<string | null>;
  /** An issue's author and their association with the repository (one API call). */
  issueAuthor(projectId: string, number: number): Promise<IssueAuthor>;
  /**
   * Everyone who commented on an issue or pull request, one entry per comment: its conversation
   * and, with `pr`, the pull request's reviews and review comments.
   */
  commenters(projectId: string, number: number, opts: { pr: boolean }): Promise<Commenter[]>;
  createIssue(
    projectId: string,
    req: { title: string; body: string; labels: string[] },
  ): Promise<GitHubIssueRef>;
  labelIssue(projectId: string, number: number, labels: string[]): Promise<void>;
  /** Remove labels from an issue (one it doesn't have is no error); the projection follows. */
  unlabelIssue(projectId: string, number: number, labels: string[]): Promise<void>;
  comment(projectId: string, number: number, body: string): Promise<void>;
  /** Open issues (projection), for intake. */
  openIssues(projectId: string): GithubIssue[];
  /** One issue from the projection (open or closed); null when it was never synced. */
  issue(projectId: string, number: number): GithubIssue | null;
}

const LOGIN_TTL_MS = 10 * 60_000;

/** `FactoryIssues` over the real `GithubService` (Octokit, the issue projection). */
export class GithubFactoryIssues implements FactoryIssues {
  private login: { value: string | null; at: number } | null = null;

  constructor(private readonly github: GithubService) {}

  async viewerLogin(): Promise<string | null> {
    if (this.login && Date.now() - this.login.at < LOGIN_TTL_MS) return this.login.value;
    const value = await this.github
      .connection()
      .then((c) => c.login)
      .catch(() => null);
    // Remember a failure only briefly, so trust comes back as soon as GitHub does.
    this.login = { value, at: value ? Date.now() : Date.now() - LOGIN_TTL_MS + 30_000 };
    return value;
  }

  async issueAuthor(projectId: string, number: number): Promise<IssueAuthor> {
    return people.issueAuthor(this.github.client, this.github.githubRepo(projectId), number);
  }

  async commenters(projectId: string, number: number, opts: { pr: boolean }): Promise<Commenter[]> {
    return people.commenters(
      this.github.client,
      this.github.githubRepo(projectId),
      number,
      opts.pr,
    );
  }

  async createIssue(projectId: string, req: { title: string; body: string; labels: string[] }) {
    const issue = await this.github.createIssue(projectId, req);
    return { number: issue.number, url: issue.url, title: issue.title };
  }

  async labelIssue(projectId: string, number: number, labels: string[]): Promise<void> {
    await this.github.labelIssue(projectId, number, { add: labels, remove: [] });
  }

  async unlabelIssue(projectId: string, number: number, labels: string[]): Promise<void> {
    await this.github.labelIssue(projectId, number, { add: [], remove: labels });
  }

  async comment(projectId: string, number: number, body: string): Promise<void> {
    await this.github.commentOnIssue(projectId, number, body);
  }

  openIssues(projectId: string): GithubIssue[] {
    return this.github.data.issues(projectId, "open", 200);
  }

  issue(projectId: string, number: number): GithubIssue | null {
    return this.github.data.issue(projectId, number) ?? null;
  }
}
