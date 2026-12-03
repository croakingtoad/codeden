import {
  type ChecksState,
  GithubAuthorAssociation,
  type GithubCheck,
  type GithubChecksSummary,
  type GithubPr,
  type GithubReview,
  githubPrId,
  type Mergeable,
  type ReviewDecision,
} from "@codeden/contracts";
import type { GithubClient } from "./client";

/** Batched GraphQL reads of pull requests: state, checks, reviews, mergeability, commits. */

const PR_FIELDS = `
fragment PrFields on PullRequest {
  number title url state isDraft merged mergedAt closedAt createdAt updatedAt body
  headRefName baseRefName headRefOid mergeable reviewDecision
  author { login }
  closingIssuesReferences(first: 10) { nodes { number } }
  commits(last: 50) { nodes { commit { oid messageHeadline } } }
  head: commits(last: 1) {
    nodes { commit { statusCheckRollup { state contexts(first: 100) { nodes {
      __typename
      ... on CheckRun { name status conclusion detailsUrl }
      ... on StatusContext { context state targetUrl }
    } } } } }
  }
  reviews(last: 20) { nodes { id author { login } authorAssociation state body submittedAt url } }
  reviewRequests(first: 20) { nodes { requestedReviewer {
    __typename
    ... on User { login }
    ... on Bot { login }
    ... on Mannequin { login }
    ... on Team { combinedSlug }
  } } }
}`;

/** PRs per GraphQL request (aliases in one query). */
export const PR_BATCH_SIZE = 20;

interface GqlContext {
  __typename: "CheckRun" | "StatusContext";
  name?: string;
  status?: string;
  conclusion?: string | null;
  detailsUrl?: string | null;
  context?: string;
  state?: string;
  targetUrl?: string | null;
}

/** A `PullRequest` node as returned by `PR_FIELDS`. */
export interface GqlPullRequest {
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  merged: boolean;
  mergedAt: string | null;
  closedAt: string | null;
  createdAt: string;
  updatedAt: string;
  body: string;
  headRefName: string;
  baseRefName: string;
  headRefOid: string | null;
  mergeable: "MERGEABLE" | "CONFLICTING" | "UNKNOWN";
  reviewDecision: "APPROVED" | "CHANGES_REQUESTED" | "REVIEW_REQUIRED" | null;
  author: { login: string } | null;
  closingIssuesReferences: { nodes: Array<{ number: number } | null> } | null;
  commits: { nodes: Array<{ commit: { oid: string; messageHeadline: string } } | null> };
  head: {
    nodes: Array<{
      commit: {
        statusCheckRollup: {
          state: string;
          contexts: { nodes: Array<GqlContext | null> };
        } | null;
      };
    } | null>;
  };
  reviewRequests?: {
    nodes: Array<{
      requestedReviewer: { __typename: string; login?: string; combinedSlug?: string } | null;
    } | null>;
  } | null;
  reviews: {
    nodes: Array<{
      id: string;
      author: { login: string } | null;
      /** `OWNER`, `MEMBER`, `COLLABORATOR`, `CONTRIBUTOR`, `NONE`, ... */
      authorAssociation?: string;
      state: string;
      body: string;
      submittedAt: string | null;
      url: string | null;
    } | null>;
  };
}

/** A PR as read, with the account that read it. */
export interface FetchedPr {
  node: GqlPullRequest;
  /**
   * Login of the account the request ran as (GraphQL `viewer`, answered in the same request, so
   * it is the credential actually used, after any 401 refresh). Null when GitHub didn't say.
   */
  viewer: string | null;
}

/** Fetch up to `PR_BATCH_SIZE` PRs per request; missing numbers are left out. */
export async function fetchPullRequests(
  client: GithubClient,
  owner: string,
  repo: string,
  numbers: number[],
): Promise<FetchedPr[]> {
  const out: FetchedPr[] = [];
  const unique = [...new Set(numbers)];
  for (let i = 0; i < unique.length; i += PR_BATCH_SIZE) {
    const batch = unique.slice(i, i + PR_BATCH_SIZE);
    const fields = batch.map((n) => `pr${n}: pullRequest(number: ${n}) { ...PrFields }`).join("\n");
    const query = `query($owner: String!, $repo: String!) {
  viewer { login }
  repository(owner: $owner, name: $repo) {
${fields}
  }
}
${PR_FIELDS}`;
    const data = await client.graphql<{
      viewer?: { login?: string | null } | null;
      repository: Record<string, GqlPullRequest | null> | null;
    }>(query, { owner, repo });
    const viewer = data.viewer?.login || null;
    for (const node of Object.values(data.repository ?? {})) if (node) out.push({ node, viewer });
  }
  return out;
}

const FAILED = new Set([
  "FAILURE",
  "TIMED_OUT",
  "CANCELLED",
  "ACTION_REQUIRED",
  "STARTUP_FAILURE",
  "ERROR",
]);

/** Summarise a head commit's check runs and commit statuses. */
export function summarizeChecks(
  rollup: { state: string; contexts: { nodes: Array<GqlContext | null> } } | null,
): GithubChecksSummary {
  const checks: GithubCheck[] = [];
  let passed = 0;
  let failed = 0;
  let pending = 0;
  for (const c of rollup?.contexts.nodes ?? []) {
    if (!c) continue;
    if (c.__typename === "CheckRun") {
      const done = c.status === "COMPLETED";
      const conclusion = c.conclusion ?? null;
      if (!done) pending++;
      else if (conclusion && FAILED.has(conclusion)) failed++;
      else passed++;
      checks.push({
        name: c.name ?? "check",
        status: (c.status ?? "").toLowerCase(),
        conclusion: conclusion ? conclusion.toLowerCase() : null,
        url: c.detailsUrl ?? null,
      });
    } else {
      const state = c.state ?? "PENDING";
      const done = state !== "PENDING" && state !== "EXPECTED";
      if (!done) pending++;
      else if (FAILED.has(state)) failed++;
      else passed++;
      checks.push({
        name: c.context ?? "status",
        status: done ? "completed" : "pending",
        conclusion: done ? state.toLowerCase() : null,
        url: c.targetUrl ?? null,
      });
    }
  }
  return {
    state: rollupState(rollup?.state, checks.length),
    total: checks.length,
    passed,
    failed,
    pending,
    checks,
  };
}

function rollupState(state: string | undefined, count: number): ChecksState {
  if (!state || count === 0)
    return state === "PENDING" || state === "EXPECTED" ? "pending" : "none";
  if (state === "SUCCESS") return "success";
  if (state === "FAILURE" || state === "ERROR") return "failure";
  return "pending";
}

const REVIEW_STATES: Record<string, GithubReview["state"]> = {
  APPROVED: "approved",
  CHANGES_REQUESTED: "changes_requested",
  COMMENTED: "commented",
  DISMISSED: "dismissed",
  PENDING: "pending",
};

/**
 * GitHub's `CommentAuthorAssociation` (GraphQL) or `author_association` (REST); a value this
 * build doesn't know counts as `none`.
 */
export function authorAssociation(value: string | null | undefined): GithubAuthorAssociation {
  const parsed = GithubAuthorAssociation.safeParse(value?.toLowerCase());
  return parsed.success ? parsed.data : "none";
}

/** Issue numbers named by closing keywords in a PR body (`Fixes #12`, `closes #3`). */
export function closingIssueNumbers(body: string): number[] {
  const out = new Set<number>();
  const re = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?\s+#(\d+)\b/gi;
  for (const m of body.matchAll(re)) out.add(Number(m[1]));
  return [...out];
}

/**
 * The lines of a PR body that use a closing keyword followed by a reference, whatever names the
 * issue (`Fixes #12`, `Fixes CDEN-12`): tracker-agnostic, so a tracker parses its own keys from
 * them when it reads them, and a change to that parsing needs no re-sync.
 */
export function closingLines(body: string): string[] {
  // Non-breaking spaces (pasted from rich text) read as spaces.
  const lines = body.split(/\r?\n/).map((line) => line.replace(/ /g, " ").trim());
  const found: string[] = [];
  for (const [index, line] of lines.entries()) {
    let match = CLOSING_ON_LINE.exec(line);
    let text = line;
    if (!match) {
      // `Fixes` ending a line, wrapped before its reference: keep the two lines as one.
      match = CLOSING_AT_END.exec(line);
      const next = lines[index + 1];
      if (!match || !next) continue;
      text = `${line} ${next}`;
    }
    found.push(
      text.length <= MAX_CLOSING_LINE
        ? text
        : text.slice(match.index, match.index + MAX_CLOSING_LINE),
    );
  }
  if (found.length <= MAX_CLOSING_LINES) return found;
  // Over the cap (a changelog full of "fixed …"): lines whose keyword names an issue reference
  // are kept first, so prose can't push out a real one (CDEN-115); body order is kept.
  const ranked = found.map((text, index) => ({ text, index, ref: CLOSING_REF.test(text) }));
  return [...ranked.filter((l) => l.ref), ...ranked.filter((l) => !l.ref)]
    .slice(0, MAX_CLOSING_LINES)
    .sort((a, b) => a.index - b.index)
    .map((l) => l.text);
}

/**
 * What a tracker reads a PR's closing references from (`parseClosingRefs`): its title, commit
 * headlines and the body's closing-keyword lines. A PR synced before those lines were kept has
 * title and commits only.
 */
export function prClosingText(pr: Pick<GithubPr, "title" | "commits" | "closingLines">): string {
  return [pr.title, ...pr.commits.map((c) => c.message), ...(pr.closingLines ?? [])].join("\n");
}

const CLOSING_KEYWORD = String.raw`\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s*:?`;
/** A closing keyword and, after a space, its reference on the same line. */
const CLOSING_ON_LINE = new RegExp(`${CLOSING_KEYWORD}[^\\S\\r\\n]+\\S`, "i");
/** A closing keyword that ends its line. */
const CLOSING_AT_END = new RegExp(`${CLOSING_KEYWORD}$`, "i");
/**
 * A closing keyword followed by an issue-reference shape: `#12`, `owner/repo#12`, `KEY-12` (or
 * `team.KEY-12`), or an issue URL.
 */
const CLOSING_REF = new RegExp(
  `${CLOSING_KEYWORD}\\s+(?:[\\w.-]+/[\\w.-]+)?(?:#\\d+\\b|[A-Za-z][\\w.]*-\\d+\\b|https?://\\S)`,
  "i",
);
/**
 * Caps on what a PR keeps (CDEN-35): a body closes a handful of issues, so 20 lines of at most
 * 200 characters (from the keyword on, for a longer line) hold every real one while a pasted
 * changelog full of "fixed" can't grow the projection.
 */
const MAX_CLOSING_LINES = 20;
const MAX_CLOSING_LINE = 200;

/** Logins and team slugs a PR's review is requested from, sorted and de-duplicated. */
function requestedReviewers(node: GqlPullRequest): string[] {
  const out = new Set<string>();
  for (const r of node.reviewRequests?.nodes ?? []) {
    const who = r?.requestedReviewer;
    const name = who?.login ?? who?.combinedSlug;
    if (name) out.add(name);
  }
  return [...out].sort();
}

/** Map a GraphQL PR to the projection entity. `sessionId` is resolved by the caller. */
export function toGithubPr(
  projectId: string,
  node: GqlPullRequest,
  sessionId: string | null,
): GithubPr {
  const state: GithubPr["state"] = node.merged
    ? "merged"
    : node.state === "CLOSED"
      ? "closed"
      : node.isDraft
        ? "draft"
        : "open";
  const linked = new Set<number>(closingIssueNumbers(node.body ?? ""));
  for (const ref of node.closingIssuesReferences?.nodes ?? []) if (ref) linked.add(ref.number);
  const decision: ReviewDecision =
    node.reviewDecision === "APPROVED"
      ? "approved"
      : node.reviewDecision === "CHANGES_REQUESTED"
        ? "changes_requested"
        : node.reviewDecision === "REVIEW_REQUIRED"
          ? "review_required"
          : "none";
  const mergeable: Mergeable =
    node.mergeable === "MERGEABLE"
      ? "mergeable"
      : node.mergeable === "CONFLICTING"
        ? "conflicting"
        : "unknown";
  return {
    id: githubPrId(projectId, node.number),
    projectId,
    number: node.number,
    title: node.title,
    state,
    url: node.url,
    author: node.author?.login ?? null,
    headBranch: node.headRefName,
    baseBranch: node.baseRefName,
    headSha: node.headRefOid,
    checks: summarizeChecks(node.head.nodes.at(-1)?.commit.statusCheckRollup ?? null),
    reviewDecision: decision,
    reviews: node.reviews.nodes
      .filter((r): r is NonNullable<typeof r> => r !== null)
      .map((r) => ({
        id: r.id,
        author: r.author?.login ?? null,
        authorAssociation: authorAssociation(r.authorAssociation),
        state: REVIEW_STATES[r.state] ?? "commented",
        body: r.body,
        submittedAt: r.submittedAt,
        url: r.url,
      })),
    mergeable,
    linkedIssues: [...linked].sort((a, b) => a - b),
    requestedReviewers: requestedReviewers(node),
    commits: node.commits.nodes
      .filter((c): c is NonNullable<typeof c> => c !== null)
      .map((c) => ({ sha: c.commit.oid, message: c.commit.messageHeadline })),
    closingLines: closingLines(node.body ?? ""),
    sessionId,
    createdAt: node.createdAt,
    updatedAt: node.updatedAt,
    mergedAt: node.mergedAt,
    closedAt: node.closedAt,
  };
}
