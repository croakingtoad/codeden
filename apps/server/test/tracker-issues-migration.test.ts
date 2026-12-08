import { copyFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { EventEnvelope, type GithubIssue } from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { type Database, findMigrationsDir, openDatabase } from "../src/db/client";
import { rowToProject } from "../src/db/rows";
import { projects } from "../src/db/schema";
import { applyProjection } from "../src/events/projector";
import { GithubStore } from "../src/services/github/store";
import { removeTree } from "./support/remove-tree";

/**
 * CDEN-12: `github_issues` -> `tracker_issues` plus `tracker_sync_state`. Every pre-existing
 * column and row survives, each row becomes a GitHub issue keyed `#<number>`, and replaying the
 * v0.7.12 parity fixture projects the same issues as before. CDEN-20 extends the replay to every
 * projection table v0.7.12 wrote (NFR-1).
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
  "initiative_id",
  "priority",
  "assignee",
  "delegate",
  "status_name",
  "state_type",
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

/** A migrations folder of the ones before the tracker migration: a 0.7.12 database. */
function before(): string {
  const dir = tempDir();
  for (const name of names.filter((n) => TRACKER !== undefined && n < TRACKER)) {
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

  /**
   * CDEN-20 (NFR-1): the same replay, compared with what the v0.7.12 projector itself wrote
   * (`projections-0.7.12.json`, made by running caebbedd's `applyProjection` over the fixture).
   * Every 0.7.12 column of every table holds the same values, the columns added since are NULL or
   * the GitHub default, and no table gains rows that 0.7.12 did not write.
   */
  it("replays the v0.7.12 parity fixture into the projections v0.7.12 wrote", () => {
    const fixtures = join(import.meta.dirname, "fixtures/parity-baseline");
    const log = (
      JSON.parse(readFileSync(join(fixtures, "event-log.json"), "utf8")) as { events: unknown[] }
    ).events.map((e) => EventEnvelope.parse(e));
    const baseline = (
      JSON.parse(readFileSync(join(fixtures, "projections-0.7.12.json"), "utf8")) as {
        tables: Record<string, Record<string, unknown>[]>;
      }
    ).tables;
    const database = open(join(tempDir(), "replay.db"));
    database.db.transaction((tx) => {
      for (const e of log) applyProjection(tx, e);
    });

    const RENAMED: Record<string, string> = { github_issues: "tracker_issues" };
    const sorted = (list: Record<string, unknown>[]) => list.map((r) => JSON.stringify(r)).sort();
    const pick = (row: Record<string, unknown>, columns: string[]) =>
      Object.fromEntries(columns.map((c) => [c, row[c]]));

    // Every table 0.7.12 wrote: same rows, same values in each of its columns.
    expect(Object.keys(baseline).sort()).toEqual([
      "github_issues",
      "github_prs",
      "projects",
      "sessions",
    ]);
    for (const [table, expected] of Object.entries(baseline)) {
      const columns = Object.keys(expected[0] ?? {});
      const now = rows(database, `SELECT * FROM ${RENAMED[table] ?? table}`);
      expect(sorted(now.map((r) => pick(r, columns))), table).toEqual(sorted(expected));
    }

    // Columns added since 0.7.12: GitHub defaults, the rest NULL.
    for (const row of rows(
      database,
      `SELECT number, ${NEW_COLUMNS.join(", ")} FROM tracker_issues`,
    )) {
      const { number, tracker, key, ...rest } = row;
      expect({ tracker, key }).toEqual({ tracker: "github", key: `#${number}` });
      expect(Object.values(rest).every((v) => v === null)).toBe(true);
    }
    // CDEN-14: a 0.7.12 project event has no tracker; the contract parses it as GitHub Issues,
    // the default for a GitHub project, so the replay stores that default (migrated rows keep NULL,
    // which reads the same).
    expect(rows(database, "SELECT tracker FROM projects")).toEqual([
      { tracker: '{"kind":"github"}' },
    ]);
    const projectRow = database.db.select().from(projects).get();
    expect(projectRow && rowToProject(projectRow).tracker).toEqual({ kind: "github" });

    // New tables stay empty: the projector writes no tracker sync state from this log.
    expect(rows(database, "SELECT * FROM tracker_sync_state")).toEqual([]);
    const tables = rows(
      database,
      "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE '\\_\\_%' ESCAPE '\\' AND name NOT LIKE 'sqlite%' AND name NOT LIKE '%_fts_%'",
    ).map((r) => String(r.name));
    const written = tables.filter((t) => rows(database, `SELECT 1 FROM "${t}" LIMIT 1`).length);
    expect(written.sort()).toEqual(
      Object.keys(baseline)
        .map((t) => RENAMED[t] ?? t)
        .sort(),
    );

    // Session links: the issue each session started from, and the session each PR belongs to.
    const links = (list: Record<string, unknown>[], columns: string[]) =>
      sorted(list.map((r) => pick(r, columns)));
    expect(links(rows(database, "SELECT * FROM sessions"), ["id", "issue", "pr"])).toEqual(
      links(baseline.sessions ?? [], ["id", "issue", "pr"]),
    );
    expect(links(rows(database, "SELECT * FROM github_prs"), ["number", "session_id"])).toEqual(
      links(baseline.github_prs ?? [], ["number", "session_id"]),
    );
    expect(rows(database, "SELECT session_id FROM github_prs WHERE session_id IS NULL")).toEqual(
      [],
    );
  });
});
