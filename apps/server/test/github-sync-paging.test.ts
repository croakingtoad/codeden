import { describe, expect, it } from "vitest";
import type { GithubClient } from "../src/services/github/client";
import { listPullsBaseline } from "../src/services/github/pulls-listing";
import type { RestIssue } from "../src/services/trackers/github/diff";
import { listOpen, listSince } from "../src/services/trackers/github/sync";

// Paging of the issue listings when the list shifts between page requests (CDEN-78).

const REPO = { owner: "o", repo: "r", remoteUrl: "https://github.com/o/r", defaultBranch: "main" };
const T = Date.parse("2026-01-01T00:00:00Z");
const iso = (ms: number) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");

function issue(number: number, updatedMs: number): RestIssue {
  const at = iso(updatedMs);
  return {
    number,
    title: `Issue ${number}`,
    state: "open",
    html_url: `https://github.com/o/r/issues/${number}`,
    labels: [],
    user: null,
    comments: 0,
    created_at: iso(T + number * 1000),
    updated_at: at,
    closed_at: null,
  } as RestIssue;
}

/** A fake GitHub issues listing; `afterRequest` changes the issues after each page is served. */
function fakeClient(issues: RestIssue[], afterRequest: (request: number) => void) {
  let requests = 0;
  const serve = <T>(data: T) => {
    afterRequest(++requests);
    return data;
  };
  const page = (sorted: RestIssue[], params: { per_page: number; page?: number }) => {
    const start = ((params.page ?? 1) - 1) * params.per_page;
    return sorted.slice(start, start + params.per_page);
  };
  const client = {
    conditionalGet: async (
      _route: string,
      params: { since?: string; per_page: number; page?: number },
    ) => {
      const sorted = issues
        .filter((i) => !params.since || i.updated_at >= params.since)
        .sort((a, b) => a.updated_at.localeCompare(b.updated_at) || a.number - b.number);
      return serve({ status: 200 as const, data: page(sorted, params), etag: null });
    },
    run: async <R>(fn: (octokit: unknown) => Promise<R>) =>
      fn({
        rest: {
          issues: {
            listForRepo: async (params: { per_page: number; page?: number }) => {
              const sorted = issues
                .filter((i) => i.state === "open")
                .sort((a, b) => b.number - a.number);
              return serve({ data: page(sorted, params) });
            },
          },
        },
      }),
  } as unknown as GithubClient;
  return { client, requests: () => requests };
}

const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, k) => from + k);
const numbers = (listed: RestIssue[]) => listed.map((i) => i.number).sort((a, b) => a - b);

describe("listSince paging (CDEN-78)", () => {
  // Cursor 2 min after T, so the listing starts at T (the overlap) and pages on past page 1.
  const cursor = iso(T + 120_000);

  it("misses no issue when one from page 1 is updated and moves to the end", async () => {
    const issues = range(1, 150).map((n) => issue(n, T + n * 1000));
    const { client } = fakeClient(issues, (request) => {
      if (request === 1) issues[0] = issue(1, T + 200_000);
    });
    const { listed, pages } = await listSince(client, REPO, cursor, undefined);
    expect(numbers(listed)).toEqual(range(1, 150));
    expect(pages).toBe(2);
    // The moved issue keeps its latest copy.
    expect(listed.find((i) => i.number === 1)?.updated_at).toBe(iso(T + 200_000));
  });

  it("ends and skips nothing when full pages share one updated_at", async () => {
    const issues = [
      ...range(1, 250).map((n) => issue(n, T + 10_000)),
      ...range(251, 260).map((n) => issue(n, T + 130_000 + n)),
    ];
    const { client, requests } = fakeClient(issues, () => {});
    const { listed } = await listSince(client, REPO, cursor, undefined);
    expect(numbers(listed)).toEqual(range(1, 260));
    expect(listed).toHaveLength(260);
    // Page 1 at T, page 1 again at T + 10 s (cannot advance), then pages 2 and 3 by number.
    expect(requests()).toBe(4);
  });
});

describe("listOpen paging (CDEN-78)", () => {
  it("misses no open issue when one is closed between page requests", async () => {
    const issues = range(1, 250).map((n) => issue(n, T + n * 1000));
    const { client } = fakeClient(issues, (request) => {
      if (request === 1) issues[249] = { ...issue(250, T + 250_000), state: "closed" };
    });
    const listed = await listOpen(client, REPO);
    expect(numbers(listed).filter((n) => n !== 250)).toEqual(range(1, 249));
    expect(new Set(listed.map((i) => i.number)).size).toBe(listed.length);
  });
});

describe("listPullsBaseline paging (CDEN-317)", () => {
  it("misses no open PR when one is closed between page requests", async () => {
    const pulls = range(1, 250).map((n) => ({
      number: n,
      state: "open",
      updated_at: iso(T + n * 1000),
    }));
    let requests = 0;
    const client = {
      run: async <R>(fn: (octokit: unknown) => Promise<R>) =>
        fn({
          rest: {
            pulls: {
              list: async (params: { state: string; per_page: number; page?: number }) => {
                const sorted = pulls
                  .filter((p) => p.state === params.state)
                  .sort((a, b) => b.number - a.number);
                const start = ((params.page ?? 1) - 1) * params.per_page;
                const data = sorted.slice(start, start + params.per_page);
                // PR 250 (page 1 of the open listing) closes after page 1 is served.
                if (++requests === 1)
                  pulls[249] = { number: 250, state: "closed", updated_at: iso(T + 250_000) };
                return { data };
              },
            },
          },
        }),
    } as unknown as GithubClient;
    const listed = await listPullsBaseline(client, REPO, () => T);
    const open = listed.map((p) => p.number).filter((n) => n !== 250);
    expect(open.sort((a, b) => a - b)).toEqual(range(1, 249));
  });
});
