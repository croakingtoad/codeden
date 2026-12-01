import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEnvelope, type GithubIssue } from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { type Database, findMigrationsDir, openDatabase } from "../src/db/client";
import { applyProjection } from "../src/events/projector";
import { GithubStore } from "../src/services/github/store";
import { removeTree } from "./support/remove-tree";

/**
 * CDEN-12: `github_issues` -> `tracker_issues` plus `tracker_sync_state`. Every pre-existing
 * column and row survives, each row becomes a GitHub issue keyed `#<number>`, and replaying the
 * v0.7.12 parity fixture projects the same issues as before.
 */

const all = findMigrationsDir();
const names = readdirSync(all).filter((n) => /^\d{14}_/.test(n));
const TRACKER = names.find((n) => n.endsWith("_tracker_issues"));
const OLD_COLUMNS = [
  "project_id",
  "number",
  "title",
  "state",
  "url",
  "labels",
  "author",
  "etag",
  "body",
  "comments",
  "created_at",
  "updated_at",
  "closed_at",
  "state_reason",
  "synced_at",
];
const NEW_COLUMNS = [
  "tracker",
  "key",
  "external_id",
  "type",
  "type_name",
  "parent_key",
  "child_count",
  "open_child_count",
  "blocked_by",
  "phase",
  "initiative",
  "priority",
  "assignee",
  "delegate",
  "status_name",
  "checklist",
  "extra",
];

/** Reverses the migration by hand (drizzle has no down migrations): the 0.7.12 table again. */
const DOWN = `
CREATE TABLE github_issues (
  project_id text NOT NULL, number integer NOT NULL, title text NOT NULL, state text NOT NULL,
  url text NOT NULL, labels text NOT NULL, author text, etag text, updated_at text NOT NULL,
  synced_at text NOT NULL, body text, comments integer DEFAULT 0 NOT NULL, created_at text,
  closed_at text, state_reason text,
  CONSTRAINT github_issues_pk PRIMARY KEY(project_id, number)
);
INSERT INTO github_issues (${OLD_COLUMNS.join(", ")}) SELECT ${OLD_COLUMNS.join(", ")} FROM tracker_issues;
DROP TABLE tracker_issues;
DROP TABLE tracker_sync_state;
DELETE FROM __drizzle_migrations WHERE name = '${TRACKER}';
`;

const temps: string[] = [];
const opened: Database[] = [];

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "codeden-tracker-issues-"));
  temps.push(dir);
  return dir;
}

function open(file: string, migrations = all): Database {
  const database = openDatabase(file, migrations);
  opened.push(database);
  return database;
}

/** A migrations folder without the tracker migration: a 0.7.12 database. */
function before(): string {
  const dir = tempDir();
  for (const name of names.filter((n) => n !== TRACKER)) {
    mkdirSync(join(dir, name));
    copyFileSync(join(all, name, "migration.sql"), join(dir, name, "migration.sql"));
  }
  return dir;
}

function rows(database: Database, sql: string): Record<string, unknown>[] {
  return database.client.prepare(sql).all() as Record<string, unknown>[];
}

const OLD_SELECT = `SELECT ${OLD_COLUMNS.join(", ")} FROM %t ORDER BY project_id, number`;

afterEach(async () => {
  for (const d of opened.splice(0)) d.close();
  for (const dir of temps.splice(0)) await removeTree(dir);
});

describe("tracker_issues migration", { timeout: 30_000 }, () => {
  it("keeps every 0.7.12 row and column, backfills github/#N, and reverses cleanly", () => {
    expect(TRACKER).toBeDefined();
    const file = join(tempDir(), "0.7.12.db");
    const old = open(file, before());
    const insert = old.client.prepare(
      `INSERT INTO github_issues (${OLD_COLUMNS.join(", ")}) VALUES (${OLD_COLUMNS.map(() => "?").join(", ")})`,
    );
    // Open, closed with a reason, closed before reasons were tracked, nulls everywhere allowed.
    insert.run(
      ...[
        "p1",
        1,
        "Crash on start",
        "open",
        "https://github.com/o/r/issues/1",
        '["bug"]',
        "ann",
        null,
        "Body ✓",
        3,
        "2026-11-01T10:00:00.000Z",
        "2026-11-02T10:00:00.000Z",
        null,
        null,
        "2026-11-02T10:00:01.000Z",
      ],
    );
    insert.run(
      ...[
        "p1",
        42,
        "Docs",
        "closed",
        "https://github.com/o/r/issues/42",
        "[]",
        null,
        'W/"x"',
        null,
        0,
        null,
        "2026-11-03T10:00:00.000Z",
        "2026-11-03T10:00:00.000Z",
        "not_planned",
        "2026-11-03T10:00:01.000Z",
      ],
    );
    insert.run(
      ...[
        "p2",
        7,
        "Old",
        "closed",
        "https://github.com/o/s/issues/7",
        '["a","b"]',
        "bo",
        null,
        null,
        0,
        null,
        "2026-10-01T10:00:00.000Z",
        "2026-10-01T10:00:00.000Z",
        null,
        "2026-10-01T10:00:01.000Z",
      ],
    );
    old.client.exec(
      `INSERT INTO github_sync_state (project_id, etags, since, baseline_at, updated_at) VALUES ('p1', '{"k":"e"}', '2026-11-03T10:00:00.000Z', '2026-11-01T00:00:00.000Z', '2026-11-03T10:00:02.000Z')`,
    );
    const original = rows(old, OLD_SELECT.replace("%t", "github_issues"));
    const syncState = rows(old, "SELECT * FROM github_sync_state");
    old.close();

    const up = open(file);
    expect(rows(up, OLD_SELECT.replace("%t", "tracker_issues"))).toEqual(original);
    expect(rows(up, "SELECT * FROM github_sync_state")).toEqual(syncState);
    expect(rows(up, "SELECT name FROM sqlite_master WHERE name = 'github_issues'")).toEqual([]);
    expect(rows(up, "SELECT * FROM tracker_sync_state")).toEqual([]);
    const added = rows(up, `SELECT number, ${NEW_COLUMNS.join(", ")} FROM tracker_issues`);
    for (const row of added) {
      const { number, tracker, key, ...rest } = row;
      expect({ tracker, key }).toEqual({ tracker: "github", key: `#${number}` });
      expect(Object.values(rest).every((v) => v === null)).toBe(true);
    }
    // The store reads the migrated rows as the same GitHub issues as before.
    expect(new GithubStore(up.db).issue("p1", 42)).toMatchObject({
      tracker: "github",
      key: "#42",
      state: "closed",
      stateReason: "not_planned",
      labels: [],
    });

    up.client.exec(DOWN);
    expect(rows(up, OLD_SELECT.replace("%t", "github_issues"))).toEqual(original);
    up.close();
    // And forward again from the reversed database.
    expect(rows(open(file), OLD_SELECT.replace("%t", "tracker_issues"))).toEqual(original);
  });

  it("replays the v0.7.12 parity fixture into the same issues, keyed #N", () => {
    const fixture = JSON.parse(
      readFileSync(join(import.meta.dirname, "fixtures/parity-baseline/event-log.json"), "utf8"),
    ) as { events: unknown[] };
    const log = fixture.events.map((e) => EventEnvelope.parse(e));
    const database = open(join(tempDir(), "replay.db"));
    database.db.transaction((tx) => {
      for (const e of log) applyProjection(tx, e);
    });

    // What 0.7.12's projector wrote: each issue's latest payload, synced at that event's time.
    const expected = new Map<string, { issue: GithubIssue; ts: string }>();
    for (const e of log) {
      const issues =
        e.type === "github.synced"
          ? e.payload.issues
          : e.type.startsWith("issue.")
            ? [(e.payload as { issue: GithubIssue }).issue]
            : [];
      for (const issue of issues)
        expected.set(`${issue.projectId}#${issue.number}`, { issue, ts: e.ts });
    }
    expect(expected.size).toBeGreaterThan(0);
    const stored = rows(database, "SELECT * FROM tracker_issues ORDER BY project_id, number");
    expect(stored).toHaveLength(expected.size);
    for (const row of stored) {
      const { issue, ts } = expected.get(`${row.project_id}#${row.number}`) ?? {};
      expect(issue).toBeDefined();
      if (!issue) continue;
      expect(row).toEqual({
        project_id: issue.projectId,
        number: issue.number,
        title: issue.title,
        state: issue.state,
        url: issue.url,
        labels: JSON.stringify(issue.labels),
        author: issue.author,
        etag: null,
        body: issue.body,
        comments: issue.comments,
        created_at: issue.createdAt,
        updated_at: issue.updatedAt,
        closed_at: issue.closedAt,
        state_reason: issue.stateReason ?? null,
        synced_at: ts,
        tracker: "github",
        key: `#${issue.number}`,
        ...Object.fromEntries(NEW_COLUMNS.slice(2).map((c) => [c, null])),
      });
    }
  });
});
