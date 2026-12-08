import { type GithubIssue, GithubIssueStateReason, type NewEvent } from "@codeden/contracts";
import { type DiffOptions, isOld } from "../../github/diff";

/** The issue half of the GitHub diff (`github/diff.ts` keeps the PR half). */

/** A REST issue as listed by `GET /repos/{owner}/{repo}/issues` (PRs carry `pull_request`). */
export interface RestIssue {
  number: number;
  title: string;
  state: string;
  html_url: string;
  labels: Array<string | { name?: string | null }>;
  user: { login: string } | null;
  body?: string | null;
  comments: number;
  created_at: string;
  updated_at: string;
  closed_at: string | null;
  /** `completed`, `not_planned`, `duplicate`, `reopened` or null. */
  state_reason?: string | null;
  pull_request?: unknown;
}

/** GitHub's `state_reason` on a closed issue; `reopened` (an open issue) and unknown ones are null. */
function stateReason(raw: RestIssue): GithubIssue["stateReason"] {
  if (raw.state !== "closed") return null;
  const parsed = GithubIssueStateReason.safeParse(raw.state_reason);
  return parsed.success ? parsed.data : null;
}

export function toGithubIssue(projectId: string, raw: RestIssue): GithubIssue {
  return {
    projectId,
    tracker: "github",
    number: raw.number,
    key: `#${raw.number}`,
    title: raw.title,
    state: raw.state === "closed" ? "closed" : "open",
    url: raw.html_url,
    labels: raw.labels
      .map((l) => (typeof l === "string" ? l : (l.name ?? "")))
      .filter((l) => l.length > 0),
    author: raw.user?.login ?? null,
    body: raw.body ?? null,
    comments: raw.comments,
    createdAt: raw.created_at,
    updatedAt: raw.updated_at,
    closedAt: raw.closed_at,
    stateReason: stateReason(raw),
    sessionIds: [],
  };
}

/**
 * The lifecycle fields an `issue.updated` names when they change (FR-L5), by `changes` name.
 * GitHub issues have none of them, so their events are as before.
 */
const LIFECYCLE_CHANGES: Array<[string, (i: GithubIssue) => unknown]> = [
  ["status", (i) => i.statusName],
  ["parent", (i) => i.parentKey],
  ["children", (i) => [i.childCount, i.openChildCount]],
  ["phase", (i) => i.phase],
  ["blockedBy", (i) => i.blockedBy],
  ["links", (i) => i.issueLinks],
  ["checklist", (i) => i.checklist],
  ["initiative", (i) => [i.initiative, i.initiativeId]],
  ["priority", (i) => i.priority],
  ["assignee", (i) => i.assignee],
  ["delegate", (i) => i.delegate],
  ["type", (i) => [i.type, i.typeName]],
];

/** The names of the lifecycle fields that differ between two versions of an issue. */
export function lifecycleChanges(prev: GithubIssue, next: GithubIssue): string[] {
  const same = (a: unknown, b: unknown) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
  return LIFECYCLE_CHANGES.filter(([, read]) => !same(read(prev), read(next))).map(([n]) => n);
}

/**
 * Events for one issue: opened, labeled (labels added), commented (the comment count went up;
 * the sync fills in the new comments) or updated (anything else).
 */
export function diffIssue(
  prev: GithubIssue | undefined,
  next: GithubIssue,
  opts: DiffOptions = {},
): NewEvent[] {
  const issue = { ...next, sessionIds: [] };
  // First seen already closed: stored like an import, so nothing keyed on `issue.opened`
  // (triage, notices) starts on it (CDEN-103).
  if (!prev && (next.state === "closed" || isOld(next.createdAt, opts))) {
    return [{ type: "issue.updated", sessionId: null, payload: { issue, changes: ["imported"] } }];
  }
  if (!prev) return [{ type: "issue.opened", sessionId: null, payload: { issue } }];
  const added = next.labels.filter((l) => !prev.labels.includes(l));
  const changes: string[] = [];
  if (prev.title !== next.title) changes.push("title");
  if ((prev.body ?? "") !== (next.body ?? "")) changes.push("body");
  if (prev.state !== next.state) changes.push("state");
  else if ((prev.stateReason ?? null) !== (next.stateReason ?? null)) changes.push("state_reason");
  if (next.labels.length !== prev.labels.length + added.length) changes.push("labels");
  // More comments is `issue.commented`; fewer (a deletion) is just an update.
  if (next.comments < prev.comments) changes.push("comments");
  changes.push(...lifecycleChanges(prev, next));
  const events: NewEvent[] = [];
  if (added.length > 0) {
    events.push({ type: "issue.labeled", sessionId: null, payload: { issue, added } });
  }
  if (next.comments > prev.comments) {
    events.push({ type: "issue.commented", sessionId: null, payload: { issue, comments: [] } });
  }
  if (changes.length > 0) {
    events.push({ type: "issue.updated", sessionId: null, payload: { issue, changes } });
  }
  return events;
}
