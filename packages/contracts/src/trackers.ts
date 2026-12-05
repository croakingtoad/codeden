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

/**
 * What a project's tracker supports, as its adapter declares it. The UI and the factory branch on
 * these flags, never on the tracker's kind (FR-S2). The server reads them from the tracker
 * registry and sends them with `GET /api/projects/:id/tracker`.
 */
export const TrackerCapabilities = z.object({
  /** Issues carry labels. */
  labels: z.boolean(),
  /** Labels the project lacks can be created (otherwise they are skipped). */
  createLabels: z.boolean(),
  /** A closed issue says why (completed, not planned, duplicate). */
  stateReasons: z.boolean(),
  /** Issues have a type (feature, bug, task, ...). */
  issueTypes: z.boolean(),
  /** How deep parent/child issues nest: 0 for flat issues. */
  hierarchy: z.number().int().nonnegative(),
  /** Issues belong to phases (cycles, milestones, sprints): `listPhases` works. */
  phases: z.boolean(),
  /** Issues can block one another: `link` with `blocks` works. */
  dependencies: z.boolean(),
  /**
   * `link` with `relates` and `duplicates` works even without `dependencies` (a duplicate is
   * linked to the issue it duplicates). Absent means false.
   */
  relations: z.boolean().optional(),
  /** Issues carry checklists (acceptance criteria): `setChecklistItem` works. */
  checklists: z.boolean(),
  /** Issues carry a priority. */
  priority: z.boolean(),
  /** `sync` can ask "anything changed?" cheaply (e.g. an ETag) instead of a full read. */
  conditionalPolling: z.boolean(),
  /** A pull request's closing keyword links and closes the issue without CodeDen's help. */
  nativePrLinking: z.boolean(),
  /**
   * The tracker's issues are the code host's own issues (GitHub Issues), so an issue's number is
   * also its number on the code host. Absent means false: a tracker with its own numbering, even
   * one the code host links natively (`nativePrLinking`).
   */
  issuesOnCodeHost: z.boolean().optional(),
  /** CodeDen can claim an issue for its runner in the tracker (assignee or delegate). */
  runnerClaim: z.boolean(),
  /**
   * Issues sit in status columns, each of a stateType (`TrackerStateType`), and CodeDen moves
   * them as work is accepted, started, finished or dropped (plan §5.2, `TrackerStatusMoves`).
   * Absent means false: the issue is only open or closed (GitHub Issues), as CodeDen left it.
   */
  statusColumns: z.boolean().optional(),
  /**
   * Documents (PRD, spec, ADR) link to issues: `linkedDocuments` and `attachDocument` work
   * (FR-L10). Absent means false: briefs carry no documents and a spec is posted as a comment.
   */
  documents: z.boolean().optional(),
  /**
   * Issues belong to initiatives (`TrackerIssue.initiativeId`), reporting groups that are never
   * phases (FR-L1, FR-L4); an itsaplan initiative belongs to one project: the Issues tab shows and filters them, and the
   * factory's board, scorecard and digest report per initiative (FR-L13). Absent means false
   * (GitHub Issues, NFR-3).
   */
  initiatives: z.boolean().optional(),
});
export type TrackerCapabilities = z.infer<typeof TrackerCapabilities>;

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
  /**
   * The name of the initiative the issue belongs to (`capabilities.initiatives`), its latest title
   * in the tracker; null without one. Shown, never used to tell initiatives apart: that is
   * `initiativeId` (`initiativeKey`).
   */
  initiative: z.string().nullable().optional(),
  /**
   * The tracker's id of the issue's initiative; null without one. Absent or null on an issue
   * synced before ids were kept, until its next sync (`initiativeKey` falls back to the title).
   */
  initiativeId: z.string().nullable().optional(),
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

/**
 * What tells an issue's initiative apart (FR-L13): the factory's per-initiative groups, the board's
 * lanes and the Issues tab's filter key on it. It is the initiative's id, so two initiatives with
 * the same title stay apart and a renamed one stays one. An issue synced before ids were kept
 * falls back to its title, prefixed so it never equals an id. Null without an initiative.
 */
export function initiativeKey(
  issue: Pick<TrackerIssue, "initiative" | "initiativeId">,
): string | null {
  if (issue.initiativeId) return issue.initiativeId;
  return issue.initiative ? `title:${issue.initiative}` : null;
}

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
