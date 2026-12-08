import type { GitHubRepo } from "@codeden/contracts";
import {
  BASELINE_CLOSED_DAYS,
  BASELINE_OPEN_PAGES,
  overlap,
  PAGE_SIZE,
} from "../trackers/github/sync";
import type { GithubClient } from "./client";

/**
 * PR-only listings for a GitHub project whose issues live in another tracker (FR-S5): the same
 * windows as the issues listing (`trackers/github/sync.ts`), read from `GET /pulls`, so the poll
 * never asks GitHub for issues. A project on GitHub Issues keeps the shared issues listing.
 */

/** A PR as the listing returns it; only what the poll uses to pick the PRs to refresh. */
export interface ListedPull {
  number: number;
  updated_at: string;
}

/** What the incremental listing returned: nothing (`pages` 0) when GitHub answered 304. */
export interface PullsListing {
  listed: ListedPull[];
  pages: number;
  /** The first page's ETag. */
  etag: string | null;
}

/**
 * The incremental listing's request cap: most recently updated first, a poll pages back only
 * until the cursor, and a long outage is caught up over the next polls' periodic refresh.
 */
const MAX_SINCE_PAGES = 10;

/**
 * First import: open PRs plus those closed in the last 30 days, as the issues baseline. A PR
 * closed while the pages are read shifts the later ones a place left (CDEN-317): when there was
 * more than one page, a second pass picks up what the first one skipped.
 */
export async function listPullsBaseline(
  client: GithubClient,
  repo: GitHubRepo,
  now: () => number,
): Promise<ListedPull[]> {
  const listed: ListedPull[] = [];
  const since = new Date(now() - BASELINE_CLOSED_DAYS * 86_400_000).toISOString();
  await client.run(async (octokit) => {
    const open = new Map<number, ListedPull>();
    for (let pass = 1; pass <= 2; pass++) {
      let page = 1;
      for (; page <= BASELINE_OPEN_PAGES; page++) {
        const res = await octokit.rest.pulls.list({
          owner: repo.owner,
          repo: repo.repo,
          state: "open",
          per_page: PAGE_SIZE,
          page,
        });
        for (const pull of res.data) {
          if (!open.has(pull.number)) open.set(pull.number, pick(pull));
        }
        if (res.data.length < PAGE_SIZE) break;
      }
      if (page === 1) break;
    }
    listed.push(...open.values());
    const closed = await octokit.rest.pulls.list({
      owner: repo.owner,
      repo: repo.repo,
      state: "closed",
      sort: "updated",
      direction: "desc",
      per_page: PAGE_SIZE,
    });
    listed.push(...closed.data.map(pick).filter((p) => p.updated_at >= since));
  });
  return listed;
}

/**
 * PRs updated since the cursor (with the issues listing's overlap), newest first: `GET /pulls`
 * has no `since`, so it pages back until it passes the cursor. The first page is conditional
 * (`If-None-Match`), so an idle poll costs a 304.
 */
export async function listPullsSince(
  client: GithubClient,
  repo: GitHubRepo,
  since: string | null,
  ifNoneMatch: string | undefined,
): Promise<PullsListing> {
  const from = since ? overlap(since) : null;
  const listed: ListedPull[] = [];
  let etag: string | null = null;
  let pages = 0;
  while (pages < MAX_SINCE_PAGES) {
    const res = await client.conditionalGet<Array<{ number: number; updated_at: string }>>(
      "GET /repos/{owner}/{repo}/pulls",
      {
        owner: repo.owner,
        repo: repo.repo,
        state: "all",
        sort: "updated",
        direction: "desc",
        per_page: PAGE_SIZE,
        ...(pages > 0 ? { page: pages + 1 } : {}),
      },
      pages === 0 ? ifNoneMatch : undefined,
    );
    if (res.status === 304) break;
    pages++;
    if (pages === 1) etag = res.etag;
    const fresh = res.data.map(pick).filter((p) => !from || p.updated_at >= from);
    listed.push(...fresh);
    // A short page, or one reaching past the cursor, is the last one needed.
    if (res.data.length < PAGE_SIZE || fresh.length < res.data.length || !from) break;
  }
  return { listed, pages, etag };
}

function pick(raw: { number: number; updated_at: string }): ListedPull {
  return { number: raw.number, updated_at: raw.updated_at };
}
