import type { GithubPr, NewEvent } from "@codeden/contracts";

/**
 * Turn "what we had" vs "what GitHub says now" into domain events (§9, §10 triggers). Pure, so
 * the sync's event semantics are unit-tested without a network. The issue half lives in
 * `trackers/github/diff.ts`.
 */

/**
 * Options for items seen for the first time. `importedBefore`: when the project's first
 * import ran; an unknown item created before it is old news (`*.updated` with `imported`),
 * not a newly opened one.
 */
export interface DiffOptions {
  importedBefore?: string | null;
  /**
   * Login of the account `next` was read with (`FetchedPr.viewer`); carried on
   * `review.submitted`, where it decides which reviews count as CodeDen's own account's.
   */
  viewer?: string | null;
}

export function isOld(createdAt: string | null, opts: DiffOptions): boolean {
  return Boolean(createdAt && opts.importedBefore && createdAt < opts.importedBefore);
}

const PR_FIELDS: Array<keyof GithubPr> = [
  "title",
  "state",
  "headSha",
  "baseBranch",
  "reviewDecision",
  "mergeable",
  "linkedIssues",
  "sessionId",
  "requestedReviewers",
];

/**
 * Reviewers requested now that were not before. A row without the field (synced before it
 * was tracked) is unknown, so nothing counts as new.
 */
function newReviewRequests(prev: GithubPr | undefined, next: GithubPr): string[] {
  if (prev && prev.requestedReviewers === undefined) return [];
  const before = new Set(prev?.requestedReviewers ?? []);
  return (next.requestedReviewers ?? []).filter((r) => !before.has(r));
}

/**
 * Events for one PR. Terminal transitions (merged, closed) and check outcomes get their own
 * event; new reviews become `review.submitted`; other field changes become `pr.updated`.
 * Each event carries the latest row, so applying any one of them leaves the projection current.
 */
export function diffPr(
  prev: GithubPr | undefined,
  next: GithubPr,
  opts: DiffOptions = {},
): NewEvent[] {
  const sessionId = next.sessionId;
  const pr = next;
  if (!prev && isOld(next.createdAt, opts)) {
    return [{ type: "pr.updated", sessionId, payload: { pr, changes: ["imported"] } }];
  }
  if (!prev) {
    const events: NewEvent[] = [{ type: "pr.opened", sessionId, payload: { pr } }];
    if (next.state === "merged") events.push({ type: "pr.merged", sessionId, payload: { pr } });
    else if (next.state === "closed")
      events.push({ type: "pr.closed", sessionId, payload: { pr } });
    const reviewers = newReviewRequests(undefined, next);
    if (reviewers.length > 0 && next.state !== "merged" && next.state !== "closed") {
      events.push({ type: "pr.review_requested", sessionId, payload: { pr, reviewers } });
    }
    return events;
  }
  const events: NewEvent[] = [];
  const seen = new Set(prev.reviews.map((r) => r.id));
  for (const review of next.reviews) {
    if (!seen.has(review.id) && review.state !== "pending") {
      events.push({
        type: "review.submitted",
        sessionId,
        payload: { pr, review, viewer: opts.viewer ?? null },
      });
    }
  }
  const reviewers = newReviewRequests(prev, next);
  if (reviewers.length > 0) {
    events.push({ type: "pr.review_requested", sessionId, payload: { pr, reviewers } });
  }
  let changes: string[] = PR_FIELDS.filter(
    (f) => JSON.stringify(prev[f] ?? null) !== JSON.stringify(next[f] ?? null),
  );
  const removedRequest = (prev.requestedReviewers ?? []).some(
    (r) => !(next.requestedReviewers ?? []).includes(r),
  );
  // Only additions: `pr.review_requested` already says so. Untracked before: not a change.
  if ((reviewers.length > 0 && !removedRequest) || prev.requestedReviewers === undefined) {
    changes = changes.filter((c) => c !== "requestedReviewers");
  }
  if (prev.checks.state !== next.checks.state) changes.push("checks");
  const checksChanged = prev.checks.state !== next.checks.state || prev.headSha !== next.headSha;
  if (checksChanged && next.checks.state === "success") {
    events.push({ type: "pr.checks_passed", sessionId, payload: { pr } });
    changes = changes.filter((c) => c !== "checks");
  } else if (checksChanged && next.checks.state === "failure") {
    events.push({ type: "pr.checks_failed", sessionId, payload: { pr } });
    changes = changes.filter((c) => c !== "checks");
  }
  if (prev.state !== "merged" && next.state === "merged") {
    events.push({ type: "pr.merged", sessionId, payload: { pr } });
    changes = changes.filter((c) => c !== "state");
  } else if (prev.state !== "closed" && next.state === "closed") {
    events.push({ type: "pr.closed", sessionId, payload: { pr } });
    changes = changes.filter((c) => c !== "state");
  }
  // Keep the projection current even when only incidental fields changed (checks list, commits).
  const incidental =
    events.length === 0 && changes.length === 0 && JSON.stringify(prev) !== JSON.stringify(next);
  if (changes.length > 0 || incidental) {
    events.push({
      type: "pr.updated",
      sessionId,
      payload: { pr, changes: changes.length > 0 ? changes : ["details"] },
    });
  }
  return events;
}
