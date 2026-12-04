import type { TrackerIssueLinkKind, TrackerPhase, TrackerStateType } from "@codeden/contracts";
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Issue tracker projections (§6, §9). `tracker_issues` (formerly `github_issues`) is written in
 * the same transaction as the issue events (`github.synced`, `issue.*`), so it can be rebuilt
 * from the log. `tracker_sync_state` is operational (cursors), like `github_sync_state`, and is
 * not event-sourced.
 */

const json = <T>(name: string) => text(name, { mode: "json" }).$type<T>();

export const trackerIssues = sqliteTable(
  "tracker_issues",
  {
    projectId: text("project_id").notNull(),
    /** The per-project integer: GitHub's issue number, itsaplan's sequence number. */
    number: integer("number").notNull(),
    title: text("title").notNull(),
    state: text("state").notNull(),
    url: text("url").notNull(),
    labels: json<string[]>("labels").notNull(),
    author: text("author"),
    /** Unused (ETags live in `github_sync_state`); kept for the existing column. */
    etag: text("etag"),
    body: text("body"),
    comments: integer("comments").notNull().default(0),
    createdAt: text("created_at"),
    updatedAt: text("updated_at").notNull(),
    closedAt: text("closed_at"),
    /** Why a closed issue was closed (`completed`, `not_planned`, `duplicate`). */
    stateReason: text("state_reason"),
    syncedAt: text("synced_at").notNull(),
    /** `TrackerKind`; rows from before pluggable trackers are GitHub's. */
    tracker: text("tracker").notNull().default("github"),
    /** What people write (`#12`, `CDEN-12`). */
    key: text("key").notNull(),
    externalId: text("external_id"),
    // Lifecycle columns (`TrackerIssue`), all nullable: GitHub has none of them.
    type: text("type"),
    typeName: text("type_name"),
    parentKey: text("parent_key"),
    childCount: integer("child_count"),
    openChildCount: integer("open_child_count"),
    blockedBy: json<string[]>("blocked_by"),
    phase: json<TrackerPhase>("phase"),
    initiative: text("initiative"),
    priority: text("priority"),
    assignee: text("assignee"),
    delegate: text("delegate"),
    statusName: text("status_name"),
    /** The kind of status column (backlog, unstarted, ...); the scheduler reads it (FR-F2). */
    stateType: text("state_type").$type<TrackerStateType>(),
    checklist: json<{ done: number; total: number }>("checklist"),
    /** Tracker-specific fields with no column of their own. */
    extra: json<Record<string, unknown>>("extra"),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.number] })],
);

/**
 * Links between a project's issues (FR-L1), one row per link in its stored direction: `from`
 * blocks, relates to or duplicates `to`. Projected from the `links` of the issue events, in the
 * same transaction: an issue's event replaces every row that touches it.
 */
export const trackerLinks = sqliteTable(
  "tracker_links",
  {
    projectId: text("project_id").notNull(),
    fromKey: text("from_key").notNull(),
    toKey: text("to_key").notNull(),
    kind: text("kind").$type<TrackerIssueLinkKind>().notNull(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.fromKey, t.toKey, t.kind] }),
    index("tracker_links_to").on(t.projectId, t.toKey),
  ],
);

/**
 * A project's phases (itsaplan cycles, FR-L4), as the tracker last listed them. Operational like
 * `tracker_sync_state`, not event-sourced: `TrackerSync` replaces them on a slower tick.
 */
export const trackerPhases = sqliteTable(
  "tracker_phases",
  {
    projectId: text("project_id").notNull(),
    /** `TrackerPhase.id`. */
    id: text("id").notNull(),
    name: text("name").notNull(),
    startsAt: text("starts_at"),
    endsAt: text("ends_at"),
    syncedAt: text("synced_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.id] })],
);

/** Per-project issue sync cursors of the project's tracker (not event-sourced). */
export const trackerSyncState = sqliteTable("tracker_sync_state", {
  projectId: text("project_id").primaryKey(),
  tracker: text("tracker").notNull(),
  /** The tracker's opaque sync cursor (`TrackerCursor`). */
  cursor: text("cursor"),
  /** The tracker's last-seen revision marker, to skip a sync when nothing changed. */
  rev: text("rev"),
  /** When the silent first import finished. */
  baselineAt: text("baseline_at"),
  lastSyncAt: text("last_sync_at"),
  lastError: text("last_error"),
  updatedAt: text("updated_at").notNull(),
});

/**
 * itsaplan runs CodeDen claimed for a mapped agent (FR-R1, `POST /agent-runs/claim`), kept so a
 * restart doesn't lose them: a claim hands a run out once per lease. Operational, not
 * event-sourced: itsaplan holds the run, this is CodeDen's inbox of it. Keyed by the itsaplan
 * URL and run id, so a run handed out again after its lease ran out is the same row.
 */
export const itsaplanRuns = sqliteTable(
  "itsaplan_runs",
  {
    baseUrl: text("base_url").notNull(),
    runId: integer("run_id").notNull(),
    /** The mapped agent whose key claimed it. */
    agentUserId: text("agent_user_id").notNull(),
    trigger: text("trigger").notNull(),
    prompt: text("prompt").notNull(),
    systemPrompt: text("system_prompt").notNull(),
    /** itsaplan's attempt number; each re-claim after a lease ran out is one more. */
    attempts: integer("attempts").notNull(),
    traceEvents: integer("trace_events", { mode: "boolean" }).notNull(),
    issueId: integer("issue_id"),
    issueIdentifier: text("issue_identifier"),
    sessionId: text("session_id"),
    /** `pending` until dispatched (CDEN-58). */
    status: text("status").notNull(),
    /** Progress events itsaplan has for the current attempt (CDEN-59); 0 again on a re-claim. */
    eventOffset: integer("event_offset").notNull().default(0),
    /**
     * Failed tries of its next step in a row, weighted (a transient one counts little, CDEN-201);
     * the run is given up at a bound (CDEN-181).
     */
    failures: integer("failures").notNull().default(0),
    /** Why its last step failed, or why it was given up. */
    lastError: text("last_error"),
    claimedAt: text("claimed_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.baseUrl, t.runId] })],
);
