import { z } from "zod";
import { GitHubIssueRef, GitHubPrRef, Id, Timestamp } from "./common";
import { TrackerAvailability } from "./project-tracker-api";
import {
  TrackerComment,
  TrackerIssue,
  TrackerIssueDetails,
  TrackerIssueStateReason,
  TrackerStateType,
} from "./trackers";

/**
 * GitHub issue and pull request flow (§9): projections synced from GitHub, the events the
 * sync emits, and the HTTP shapes of `/api/projects/:id/github/*`, `/api/prs/:id` (and its
 * `/diff`) and `/api/sessions/:id/github`. Local-only projects never have any of this.
 */

// ---------------------------------------------------------------- connection

/** Where the GitHub token came from: `gh auth token` at runtime, or the OS keychain. */
export const GithubTokenSource = z.enum(["gh", "keychain"]);
export type GithubTokenSource = z.infer<typeof GithubTokenSource>;

/** Whether CodeDen can reach GitHub. The token itself never leaves the server. */
export const GithubConnection = z.object({
  connected: z.boolean(),
  source: GithubTokenSource.nullable(),
  /** The authenticated user, once known. */
  login: z.string().nullable(),
  /** Why it is not connected, e.g. "Run `gh auth login`". */
  message: z.string().nullable(),
});
export type GithubConnection = z.infer<typeof GithubConnection>;

/** Sync state of one GitHub project. */
export const GithubSyncStatus = z.object({
  projectId: Id,
  lastSyncAt: Timestamp.nullable(),
  lastError: z.string().nullable(),
  /** Milliseconds between polls right now (faster while sessions have open PRs). */
  intervalMs: z.int().nonnegative(),
  nextSyncAt: Timestamp.nullable(),
});
export type GithubSyncStatus = z.infer<typeof GithubSyncStatus>;

// ---------------------------------------------------------------- entities

/** GitHub's `state_reason` on a closed issue: `TrackerIssueStateReason` under its old name. */
export const GithubIssueStateReason = TrackerIssueStateReason;
export type GithubIssueStateReason = TrackerIssueStateReason;

/** One issue: a `TrackerIssue`, kept under its old name. */
export const GithubIssue = TrackerIssue;
export type GithubIssue = TrackerIssue;

/** Combined state of a PR's head commit checks and commit statuses. `none`: no checks. */
export const ChecksState = z.enum(["none", "pending", "success", "failure"]);
export type ChecksState = z.infer<typeof ChecksState>;

/** One check run or commit status on a PR's head commit. */
export const GithubCheck = z.object({
  name: z.string(),
  /** `queued`, `in_progress`, `completed` (check runs) or `pending`/`completed` (statuses). */
  status: z.string(),
  /** `success`, `failure`, `neutral`, `skipped`, `cancelled`, `timed_out`, ... once completed. */
  conclusion: z.string().nullable(),
  url: z.string().nullable(),
});
export type GithubCheck = z.infer<typeof GithubCheck>;

export const GithubChecksSummary = z.object({
  state: ChecksState,
  total: z.int().nonnegative(),
  passed: z.int().nonnegative(),
  failed: z.int().nonnegative(),
  pending: z.int().nonnegative(),
  checks: z.array(GithubCheck),
});
export type GithubChecksSummary = z.infer<typeof GithubChecksSummary>;

/** The PR's review decision (`none` when the repo needs no reviews and none was given). */
export const ReviewDecision = z.enum(["none", "review_required", "approved", "changes_requested"]);
export type ReviewDecision = z.infer<typeof ReviewDecision>;

/**
 * How the author of a review or comment relates to the repository: GitHub's
 * `CommentAuthorAssociation`, lower-cased. `owner`, `member` (of the owning organization) and
 * `collaborator` have write access; anyone else can still review a public repository's PRs.
 */
export const GithubAuthorAssociation = z.enum([
  "owner",
  "member",
  "collaborator",
  "contributor",
  "first_time_contributor",
  "first_timer",
  "mannequin",
  "none",
]);
export type GithubAuthorAssociation = z.infer<typeof GithubAuthorAssociation>;

export const GithubReview = z.object({
  id: z.string(),
  author: z.string().nullable(),
  /**
   * The author's relation to the repository. Absent on reviews synced before it was tracked,
   * which count as from someone without write access.
   */
  authorAssociation: GithubAuthorAssociation.optional(),
  state: z.enum(["approved", "changes_requested", "commented", "dismissed", "pending"]),
  body: z.string(),
  submittedAt: Timestamp.nullable(),
  url: z.string().nullable(),
});
export type GithubReview = z.infer<typeof GithubReview>;

export const Mergeable = z.enum(["mergeable", "conflicting", "unknown"]);
export type Mergeable = z.infer<typeof Mergeable>;

/** One pull request, as projected into `github_prs`. */
export const GithubPr = z.object({
  /** `<projectId>:<number>`, the id used by `/api/prs/:id`. */
  id: z.string().min(1),
  projectId: Id,
  number: z.int().positive(),
  title: z.string(),
  state: GitHubPrRef.shape.state,
  url: z.url(),
  author: z.string().nullable(),
  headBranch: z.string(),
  baseBranch: z.string(),
  headSha: z.string().nullable(),
  checks: GithubChecksSummary,
  reviewDecision: ReviewDecision,
  /** Latest reviews, oldest first (up to 20). */
  reviews: z.array(GithubReview),
  mergeable: Mergeable,
  /** Issues the PR closes (`Fixes #N` and linked issues). */
  linkedIssues: z.array(z.int().positive()),
  /**
   * Pending review requests: user logins and team slugs (`org/team`), sorted. Absent on rows
   * synced before it was tracked, which tells the sync not to treat every request as new.
   */
  requestedReviewers: z.array(z.string()).optional(),
  /** Latest commits on the PR (up to 50), oldest first. */
  commits: z.array(z.object({ sha: z.string(), message: z.string() })),
  /**
   * The lines of the PR body that use a closing keyword (Fixes/Closes/Resolves and their forms),
   * kept whole so any tracker can parse its own keys from them later (`Fixes CDEN-12`). Absent on
   * rows synced before they were kept: the body is then unknown, not empty.
   */
  closingLines: z.array(z.string()).optional(),
  /** The CodeDen session that owns the PR (created it, or works on its head branch). */
  sessionId: Id.nullable(),
  createdAt: Timestamp.nullable(),
  updatedAt: Timestamp,
  mergedAt: Timestamp.nullable(),
  closedAt: Timestamp.nullable(),
});
export type GithubPr = z.infer<typeof GithubPr>;

/** One changed file of a PR, as GitHub lists it. */
export const GithubPrFile = z.object({
  path: z.string(),
  /** The path before a rename or copy. */
  previousPath: z.string().optional(),
  /** `added`, `removed`, `modified`, `renamed`, `copied`, `changed` or `unchanged`. */
  status: z.string(),
  additions: z.int().nonnegative(),
  deletions: z.int().nonnegative(),
});
export type GithubPrFile = z.infer<typeof GithubPrFile>;

/**
 * GitHub's detailed merge state of a PR (REST `mergeable_state`, GraphQL `MergeStateStatus`):
 * - `clean`: mergeable, with its commit status passing; `has_hooks`: the same, with pre-receive
 *   hooks;
 * - `behind`: the base branch requires branches to be up to date and this one isn't;
 * - `blocked`: a required check or review is missing; `unstable`: mergeable, with checks that
 *   aren't passing; `dirty`: the merge commit can't be made (conflicts); `draft`;
 * - `unknown`: GitHub hasn't worked it out yet. A value this build doesn't know reads as this.
 */
export const PrMergeState = z
  .enum(["clean", "has_hooks", "behind", "blocked", "unstable", "dirty", "draft", "unknown"])
  .catch("unknown");
export type PrMergeState = z.infer<typeof PrMergeState>;

/** `/api/prs/:id`: the projection plus live details. */
export const GithubPrDetails = GithubPr.extend({
  body: z.string(),
  additions: z.int().nonnegative(),
  deletions: z.int().nonnegative(),
  /** How many files GitHub counts as changed: more than `files.length` past GitHub's 3000-file list. */
  changedFiles: z.int().nonnegative(),
  /** GitHub's merge state when it was read (see `PrMergeState`); absent from older servers. */
  mergeState: PrMergeState.optional(),
  /** Every changed file GitHub lists (up to 3000), without patches (see `/api/prs/:id/diff`). */
  files: z.array(GithubPrFile),
});
export type GithubPrDetails = z.infer<typeof GithubPrDetails>;

/** One file of `/api/prs/:id/diff`: the changed file and its patch. */
export const GithubPrDiffFile = GithubPrFile.extend({
  /**
   * Unified patch with `diff --git`, `---` and `+++` headers, ready for the diff renderer.
   * Null when GitHub sends none: binary files, very large diffs, and renames or new files
   * without content changes.
   */
  patch: z.string().nullable(),
});
export type GithubPrDiffFile = z.infer<typeof GithubPrDiffFile>;

/** `/api/prs/:id/diff`: every changed file of a PR (up to GitHub's 3000) with its patch. */
export const GithubPrDiff = z.object({
  /** The head commit the diff was read at. */
  headSha: z.string().nullable(),
  /** How many files GitHub counts as changed (can exceed `files.length`, see above). */
  changedFiles: z.int().nonnegative(),
  files: z.array(GithubPrDiffFile),
});
export type GithubPrDiff = z.infer<typeof GithubPrDiff>;

/** Build the `/api/prs/:id` id of a PR. */
export function githubPrId(projectId: string, number: number): string {
  return `${projectId}:${number}`;
}

/** Parse a `/api/prs/:id` id; null when malformed. */
export function parseGithubPrId(id: string): { projectId: string; number: number } | null {
  const at = id.lastIndexOf(":");
  if (at <= 0) return null;
  const number = Number(id.slice(at + 1));
  if (!Number.isInteger(number) || number <= 0) return null;
  return { projectId: id.slice(0, at), number };
}

// ---------------------------------------------------------------- events

const issuePayload = { issue: GithubIssue };

/** A new comment on an issue, as carried by `issue.commented`. */
export const GithubNewComment = z.object({
  id: z.int(),
  author: z.string().nullable(),
  body: z.string(),
  createdAt: Timestamp,
  url: z.url(),
  /** Posted by CodeDen itself (carries its hidden marker); never triggers automations. */
  fromCodeden: z.boolean(),
});
export type GithubNewComment = z.infer<typeof GithubNewComment>;
const prPayload = { pr: GithubPr };

/**
 * Domain events from GitHub sync (§9, §10 triggers). Each carries the full projection row, so
 * `tracker_issues` / `github_prs` can be rebuilt from the log. `github.synced` is the silent
 * first import of a project (no notices or automations fire for it).
 */
export const GITHUB_EVENT_PAYLOADS = {
  "github.synced": z.object({
    projectId: Id,
    issues: z.array(GithubIssue),
    prs: z.array(GithubPr),
  }),
  /**
   * The silent first import of a project's issues from a tracker other than GitHub (GitHub
   * projects keep `github.synced`, which also carries their PRs). Replays like `github.synced`.
   */
  "tracker.synced": z.object({ projectId: Id, issues: z.array(GithubIssue) }),
  "issue.opened": z.object(issuePayload),
  "issue.labeled": z.object({ ...issuePayload, added: z.array(z.string()) }),
  /** Title, body, state or label removal changed. `changes` names the fields. */
  "issue.updated": z.object({ ...issuePayload, changes: z.array(z.string()) }),
  /**
   * Lifecycle events (FR-L5), derived by the projection from an issue event of a tracker with
   * status columns, links or subtasks (never GitHub's), and appended right after it.
   *
   * `issue.status_changed`: the issue moved to another status column. `status` is the column's
   * name, `stateType` its kind (null when the tracker didn't say).
   */
  "issue.status_changed": z.object({
    ...issuePayload,
    status: z.string(),
    stateType: TrackerStateType.nullable(),
    previousStatus: z.string(),
  }),
  /**
   * `issue.unblocked`: the last open issue blocking `issue` closed or stopped blocking it.
   * `issue.children_completed`: the last open child of `issue` closed or left it. In both, `by` is
   * the key of the issue whose event showed it (the blocker or child, or `issue` itself).
   */
  "issue.unblocked": z.object({ ...issuePayload, by: z.string() }),
  "issue.children_completed": z.object({ ...issuePayload, by: z.string() }),
  /**
   * The issue's comment count went up. `comments` are the new comments, oldest first (up to 10;
   * empty when they could not be read).
   */
  "issue.commented": z.object({ ...issuePayload, comments: z.array(GithubNewComment) }),
  "pr.opened": z.object(prPayload),
  "pr.updated": z.object({ ...prPayload, changes: z.array(z.string()) }),
  /** Reviews were requested from `reviewers` (logins or `org/team`) that were not before. */
  "pr.review_requested": z.object({ ...prPayload, reviewers: z.array(z.string()) }),
  "pr.checks_passed": z.object(prPayload),
  "pr.checks_failed": z.object(prPayload),
  "pr.merged": z.object(prPayload),
  "pr.closed": z.object(prPayload),
  /**
   * A new review. `viewer` is the login of the GitHub account CodeDen read it with (GraphQL
   * `viewer`, answered in the same request), so trusting "the account CodeDen uses" follows the
   * credential actually used. Null when GitHub didn't say; absent on events from before it was
   * tracked. Either way no account counts as CodeDen's own.
   */
  "review.submitted": z.object({
    ...prPayload,
    review: GithubReview,
    viewer: z.string().nullable().optional(),
  }),
} as const;
export type GithubEventType = keyof typeof GITHUB_EVENT_PAYLOADS;
export const GITHUB_EVENT_TYPES = Object.keys(GITHUB_EVENT_PAYLOADS) as GithubEventType[];

// ---------------------------------------------------------------- HTTP shapes

export const GithubListQuery = z.object({
  state: z.enum(["open", "closed", "all"]).default("open"),
  limit: z.coerce.number().int().min(1).max(500).default(100),
});
export type GithubListQuery = z.infer<typeof GithubListQuery>;

/**
 * `GET /api/projects/:id/github/issues?initiative=<name>`: the list query, plus only the issues of
 * one initiative (`TrackerIssue.initiative`, its name) when given (FR-L13). Without it the list is
 * as before; on a tracker without initiatives (GitHub, NFR-3) no issue matches one.
 */
export const GithubIssuesQuery = GithubListQuery.extend({
  initiative: z.string().trim().min(1).max(256).optional(),
});
export type GithubIssuesQuery = z.infer<typeof GithubIssuesQuery>;

/**
 * `GET /api/projects/:id/github/issues`: the project's issues and the state of the service they
 * come from. For a tracker on the code host (GitHub Issues) `connection` and `sync` are GitHub's;
 * for any other tracker (itsaplan) they are the tracker's own: `connection.connected` is whether
 * the tracker is ready, with `source` and `login` null and the reason in `message`, and `sync` is
 * that tracker's poll (CDEN-121).
 */
export const GithubIssuesResponse = z.object({
  connection: GithubConnection,
  sync: GithubSyncStatus.nullable(),
  issues: z.array(GithubIssue),
  /**
   * The project's tracker availability, as `GET /api/projects/:id/tracker` reports it; absent
   * from servers that predate it.
   */
  availability: TrackerAvailability.optional(),
});
export type GithubIssuesResponse = z.infer<typeof GithubIssuesResponse>;

export const GithubPrsResponse = z.object({
  connection: GithubConnection,
  sync: GithubSyncStatus.nullable(),
  prs: z.array(GithubPr),
});
export type GithubPrsResponse = z.infer<typeof GithubPrsResponse>;

export const CreateGithubIssueRequest = z.object({
  title: z.string().min(1).max(256),
  body: z.string().max(65_000).default(""),
  labels: z.array(z.string().min(1)).max(20).default([]),
});
export type CreateGithubIssueRequest = z.infer<typeof CreateGithubIssueRequest>;

export const GithubCommentRequest = z.object({ body: z.string().min(1).max(65_000) });
export type GithubCommentRequest = z.infer<typeof GithubCommentRequest>;

export const GithubCommentResponse = z.object({ id: z.int(), url: z.url() });
export type GithubCommentResponse = z.infer<typeof GithubCommentResponse>;

export const GithubLabelRequest = z.object({
  add: z.array(z.string().min(1)).max(20).default([]),
  remove: z.array(z.string().min(1)).max(20).default([]),
});
export type GithubLabelRequest = z.infer<typeof GithubLabelRequest>;

export const MergePrRequest = z.object({
  method: z.enum(["squash", "merge", "rebase"]).default("squash"),
  /** Only merge when the head is still this commit. */
  sha: z.string().optional(),
  commitTitle: z.string().max(256).optional(),
  commitMessage: z.string().max(65_000).optional(),
});
export type MergePrRequest = z.infer<typeof MergePrRequest>;

export const MergePrResponse = z.object({ merged: z.boolean(), sha: z.string().nullable() });
export type MergePrResponse = z.infer<typeof MergePrResponse>;

/** A comment on an issue or PR conversation: a `TrackerComment`, kept under its old name. */
export const GithubIssueComment = TrackerComment;
export type GithubIssueComment = TrackerComment;

/** An issue with its latest comments: `TrackerIssueDetails`, kept under its old name. */
export const GithubIssueDetails = TrackerIssueDetails;
export type GithubIssueDetails = TrackerIssueDetails;

/** Issue triage classes (§10): `ready` accepts the issue, the rest decline or defer it. */
export const TriageDecision = z.enum([
  "ready",
  "needs_info",
  "unsafe",
  "out_of_scope",
  "duplicate",
]);
export type TriageDecision = z.infer<typeof TriageDecision>;

/** Apply a triage decision: labels, an optional comment, optionally close the issue. */
export const TriageIssueRequest = z.object({
  decision: TriageDecision,
  labels: z.array(z.string().min(1)).max(20).default([]),
  removeLabels: z.array(z.string().min(1)).max(20).default([]),
  comment: z.string().min(1).max(65_000).optional(),
  /** Close the issue (as "not planned" unless the decision is `ready`). */
  close: z.boolean().default(false),
  /**
   * For `duplicate`: the number of the issue this one duplicates. A tracker that moves issues
   * through status columns links the two (`duplicates`) before canceling this one.
   */
  duplicateOf: z.int().positive().optional(),
});
export type TriageIssueRequest = z.infer<typeof TriageIssueRequest>;

export const TriageIssueResult = z.object({
  issue: GithubIssue,
  decision: TriageDecision,
  commentUrl: z.url().nullable(),
  closed: z.boolean(),
});
export type TriageIssueResult = z.infer<typeof TriageIssueResult>;

/** `/api/sessions/:id/github`: the session's issue and PR with live status. */
export const SessionGithubResponse = z.object({
  connection: GithubConnection,
  issue: GitHubIssueRef.nullable(),
  pr: GithubPr.nullable(),
  /**
   * The session's issue as the project's tracker projection holds it (its parent, cycle and
   * blockers where the tracker has them), for the session header's `part of CDEN-10 · Cycle 2`.
   * Null when the issue isn't projected; absent from servers that predate it.
   */
  trackerIssue: GithubIssue.nullable().optional(),
});
export type SessionGithubResponse = z.infer<typeof SessionGithubResponse>;
