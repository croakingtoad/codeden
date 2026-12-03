import { z } from "zod";
import { Id, Timestamp, TrackerKind } from "./common";

/**
 * Issues from a project's issue tracker (GitHub Issues or itsaplan), as projected into CodeDen.
 * The GitHub names in `github.ts` (`GithubIssue`, `GithubIssueDetails`, ...) are aliases of
 * these. Every field added for pluggable trackers is optional or defaulted, so payloads written
 * before (all GitHub) still parse, as GitHub issues keyed `#<number>`.
 */

/**
 * Where a tracker issue moves when CodeDen accepts, starts, finishes or drops work on it
 * (plan §5.2): `unstarted` is accepted and waiting (triage ready, a factory give-up).
 */
export const TrackerStatus = z.enum(["unstarted", "started", "completed", "canceled"]);
export type TrackerStatus = z.infer<typeof TrackerStatus>;

/** A time-boxed phase of a project (an itsaplan cycle). */
export const TrackerPhase = z.object({
  id: z.string().min(1),
  name: z.string(),
  startsAt: Timestamp.nullable(),
  endsAt: Timestamp.nullable(),
});
export type TrackerPhase = z.infer<typeof TrackerPhase>;

/**
 * Why a closed issue was closed: done, not planned, or a duplicate of another issue (GitHub's
 * `state_reason`).
 */
export const TrackerIssueStateReason = z.enum(["completed", "not_planned", "duplicate"]);
export type TrackerIssueStateReason = z.infer<typeof TrackerIssueStateReason>;

/** The kind of a tracker's status column; CodeDen picks columns by this, never by name. */
export const TrackerStateType = z.enum([
  "backlog",
  "unstarted",
  "started",
  "completed",
  "canceled",
]);
export type TrackerStateType = z.infer<typeof TrackerStateType>;

/** The normalised issue type; `typeName` on the issue keeps the tracker's own name. */
export const TrackerIssueType = z.enum(["feature", "bug", "task", "chore", "docs"]);
export type TrackerIssueType = z.infer<typeof TrackerIssueType>;

/** How one issue relates to another: `from` blocks, relates to or duplicates `to`. */
export const TrackerIssueLinkKind = z.enum(["blocks", "relates", "duplicates"]);
export type TrackerIssueLinkKind = z.infer<typeof TrackerIssueLinkKind>;

/** A link between two issues of a project, by key, in its stored direction (`tracker_links`). */
export const TrackerIssueLink = z.object({
  from: z.string().min(1),
  to: z.string().min(1),
  kind: TrackerIssueLinkKind,
});
export type TrackerIssueLink = z.infer<typeof TrackerIssueLink>;

const trackerIssueFields = {
  projectId: Id,
  /** Which tracker the issue lives in. Absent before trackers were pluggable: GitHub. */
  tracker: TrackerKind.default("github"),
  /** The per-project integer: GitHub's issue number, itsaplan's sequence number. */
  number: z.int().positive(),
  /** What people write (`#12`, `CDEN-12`). Defaults to `#<number>` when absent. */
  key: z.string().min(1).optional(),
  /** The tracker's own id for the issue, where it differs from `number`. */
  externalId: z.string().nullable().optional(),
  title: z.string(),
  state: z.enum(["open", "closed"]),
  url: z.url(),
  labels: z.array(z.string()),
  author: z.string().nullable(),
  body: z.string().nullable(),
  comments: z.int().nonnegative(),
  createdAt: Timestamp.nullable(),
  updatedAt: Timestamp,
  closedAt: Timestamp.nullable(),
  /**
   * Why it was closed; null while open, when the tracker doesn't say, and on issues synced
   * before this was tracked.
   */
  stateReason: TrackerIssueStateReason.nullable().optional(),
  /** CodeDen sessions working on this issue (from each session's `issue`). */
  sessionIds: z.array(Id).default([]),

  // Lifecycle fields. All nullable; absent where the tracker has no such thing (GitHub) and on
  // issues synced before they existed. Whether an issue is an epic is derived (`childCount > 0`).
  type: TrackerIssueType.nullable().optional(),
  /** The tracker's own type name (e.g. `Story`), whatever `type` it maps to. */
  typeName: z.string().nullable().optional(),
  parentKey: z.string().nullable().optional(),
  childCount: z.int().nonnegative().nullable().optional(),
  openChildCount: z.int().nonnegative().nullable().optional(),
  /** Keys of the issues blocking this one. */
  blockedBy: z.array(z.string()).nullable().optional(),
  /**
   * Every link that touches this issue, either direction (the source of `tracker_links`). Absent
   * where the tracker has no links or didn't read them; an empty list means none.
   */
  issueLinks: z.array(TrackerIssueLink).nullable().optional(),
  phase: TrackerPhase.nullable().optional(),
  initiative: z.string().nullable().optional(),
  priority: z.string().nullable().optional(),
  assignee: z.string().nullable().optional(),
  delegate: z.string().nullable().optional(),
  /** The tracker's own name for the issue's status column (e.g. `In review`). */
  statusName: z.string().nullable().optional(),
  /**
   * The kind of status column the issue sits in, as the tracker reported it on this event. Carried
   * by issue events (it feeds `issue.status_changed`); not stored in the issues projection.
   */
  stateType: TrackerStateType.nullable().optional(),
  checklist: z
    .object({ done: z.int().nonnegative(), total: z.int().nonnegative() })
    .nullable()
    .optional(),
};

/** Fills `key` with GitHub's `#<number>` on issues written without one. */
function withKey<T extends { number: number; key?: string | undefined }>(
  issue: T,
): T & { key: string } {
  return { ...issue, key: issue.key ?? `#${issue.number}` };
}

/** One issue (pull requests excluded), as projected into the issues table. */
export const TrackerIssue = z.object(trackerIssueFields).transform(withKey);
export type TrackerIssue = z.infer<typeof TrackerIssue>;

/** A comment on a tracker issue (or a GitHub PR conversation). */
export const TrackerComment = z.object({
  id: z.int(),
  author: z.string().nullable(),
  body: z.string(),
  createdAt: Timestamp,
  url: z.url(),
  /**
   * Written by CodeDen itself, as the tracker adapter tells: itsaplan by the author's user id
   * being the project's mapped agent (`identity.itsaplanUserId`, never a name), or CodeDen's
   * hidden marker. Absent where the adapter doesn't say (GitHub's listing, comments saved
   * before CDEN-32); the sync then checks the body for the marker.
   */
  fromCodeden: z.boolean().optional(),
  /**
   * Written by the account CodeDen writes as, told by the tracker's user id (itsaplan: the
   * project's mapped agent, `identity.itsaplanUserId`); never by a name or the marker, which
   * anyone can copy. Checks that must not be spoofed (the factory's evidence) read it. Absent
   * where the adapter doesn't say (GitHub, where the login itself can't be taken): the author's
   * login is compared instead.
   */
  byCodedenAccount: z.boolean().optional(),
});
export type TrackerComment = z.infer<typeof TrackerComment>;

/** An issue with its latest comments (up to 20, oldest first), for triage and briefs. */
export const TrackerIssueDetails = z
  .object({ ...trackerIssueFields, recentComments: z.array(TrackerComment) })
  .transform(withKey);
export type TrackerIssueDetails = z.infer<typeof TrackerIssueDetails>;
