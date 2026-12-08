import { type GitHubRepo, GithubIssue } from "@codeden/contracts";
import type { GithubClient } from "../../github/client";
import { type RestIssue, toGithubIssue } from "./diff";
import { BODY_LIMIT } from "./issues";

/**
 * The issue half of the GitHub poll: the issues listing, which GitHub also uses for PRs (they
 * carry `pull_request`). `GithubIssuesTracker.sync` reads it for `TrackerSync` (and hands the PRs
 * it lists to `GithubSync`); `GithubSync` reads it itself for a project with another tracker.
 */

export const BASELINE_OPEN_PAGES = 5;
export const BASELINE_CLOSED_DAYS = 30;
export const PAGE_SIZE = 100;
/** How far behind the cursor the incremental listing starts (late-listed issues, CDEN-69). */
const SINCE_OVERLAP_MS = 2 * 60_000;
/**
 * Every how many incremental polls the open issues are listed again, to catch one the `since`
 * listing indexed too late for the overlap (CDEN-102): ~15 min at the 60 s idle interval.
 */
export const RECONCILE_EVERY = 15;

/**
 * Open issues and PRs, up to `BASELINE_OPEN_PAGES` pages. An issue closed while the pages are read
 * shifts the later ones a place left, past a page boundary (CDEN-78): when there was more than one
 * page, a second pass picks up what the first one skipped.
 */
export function listOpen(client: GithubClient, repo: GitHubRepo): Promise<RestIssue[]> {
  return client.run(async (octokit) => {
    const listed = new Map<number, RestIssue>();
    for (let pass = 1; pass <= 2; pass++) {
      let page = 1;
      for (; page <= BASELINE_OPEN_PAGES; page++) {
        const res = await octokit.rest.issues.listForRepo({
          owner: repo.owner,
          repo: repo.repo,
          state: "open",
          per_page: PAGE_SIZE,
          page,
        });
        for (const issue of res.data as RestIssue[]) {
          if (!listed.has(issue.number)) listed.set(issue.number, issue);
        }
        if (res.data.length < PAGE_SIZE) break;
      }
      if (page === 1) break;
    }
    return [...listed.values()];
  });
}

/** First import: open issues and PRs plus those closed in the last 30 days. */
export async function listBaseline(
  client: GithubClient,
  repo: GitHubRepo,
  now: () => number,
): Promise<RestIssue[]> {
  const listed = await listOpen(client, repo);
  await client.run(async (octokit) => {
    const since = new Date(now() - BASELINE_CLOSED_DAYS * 86_400_000).toISOString();
    const closed = await octokit.rest.issues.listForRepo({
      owner: repo.owner,
      repo: repo.repo,
      state: "closed",
      sort: "updated",
      since,
      per_page: 100,
    });
    listed.push(...(closed.data as RestIssue[]));
  });
  return listed;
}

/** What the incremental listing returned: nothing (`pages` 0) when GitHub answered 304. */
export interface SinceListing {
  listed: RestIssue[];
  pages: number;
  /** The first page's ETag. */
  etag: string | null;
}

/**
 * Everything updated since the cursor (minus the overlap), with `If-None-Match` on the first
 * page so an unchanged repository costs nothing. Pages by `updated_at`, not page number
 * (CDEN-78): each next page starts at the last listed `updated_at` (`since` is inclusive), so an
 * issue updated mid-listing moves to the end without shifting one past a page boundary. The
 * issues listed twice keep their latest copy. A full page that all shares one `updated_at` cannot
 * advance `since`, so for that timestamp it pages by number until the timestamp changes.
 */
export async function listSince(
  client: GithubClient,
  repo: GitHubRepo,
  since: string | null,
  ifNoneMatch: string | undefined,
): Promise<SinceListing> {
  const listed = new Map<number, RestIssue>();
  let etag: string | null = null;
  let pages = 0;
  let from = since ? overlap(since) : null;
  let page = 1;
  for (;;) {
    const res = await client.conditionalGet<RestIssue[]>(
      "GET /repos/{owner}/{repo}/issues",
      {
        owner: repo.owner,
        repo: repo.repo,
        state: "all",
        sort: "updated",
        direction: "asc",
        per_page: PAGE_SIZE,
        ...(from ? { since: from } : {}),
        ...(page > 1 ? { page } : {}),
      },
      pages === 0 ? ifNoneMatch : undefined,
    );
    if (res.status === 304) break;
    pages++;
    for (const issue of res.data) listed.set(issue.number, issue);
    if (pages === 1) etag = res.etag;
    // A full page still inside the overlap window: page on until past the cursor, so it moves.
    const last = res.data.at(-1);
    if (res.data.length < PAGE_SIZE || !since || !last || last.updated_at > since) break;
    if (last.updated_at === from) page++;
    else [from, page] = [last.updated_at, 1];
  }
  return { listed: [...listed.values()], pages, etag };
}

/** A listed (non-PR) issue as the projection stores it, its body cut to `BODY_LIMIT`. */
export function issueOf(projectId: string, raw: RestIssue): GithubIssue {
  const issue = toGithubIssue(projectId, raw);
  if (issue.body && issue.body.length > BODY_LIMIT) issue.body = issue.body.slice(0, BODY_LIMIT);
  return GithubIssue.parse(issue);
}

/**
 * The `since` to query with: the cursor minus a safety margin. GitHub's listing can return an
 * issue later than issues updated after it, so a cursor taken as-is would skip it forever.
 */
export function overlap(since: string): string {
  return new Date(Date.parse(since) - SINCE_OVERLAP_MS).toISOString().replace(/\.\d{3}Z$/, "Z");
}

export function maxUpdated(
  items: Array<{ updated_at: string }>,
  current: string | null,
): string | null {
  let max = current;
  for (const item of items) if (!max || item.updated_at > max) max = item.updated_at;
  return max;
}
