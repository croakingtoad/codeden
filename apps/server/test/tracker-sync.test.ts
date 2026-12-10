import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Project, type TrackerComment, TrackerIssue } from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { rowToProject } from "../src/db/rows";
import { projects } from "../src/db/schema";
import { EventStore } from "../src/events/store";
import { ServiceError } from "../src/services/errors";
import { GithubStore } from "../src/services/github/store";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { schedule } from "../src/services/trackers/scheduler";
import { TrackerSync } from "../src/services/trackers/sync";
import { TestTracker } from "../src/services/trackers/testing/test-tracker";
import type { IssueTracker, TrackerCursor } from "../src/services/trackers/types";
import { removeTree } from "./support/remove-tree";

const ts = "2026-12-01T10:00:00.000Z";

/**
 * A minimal in-memory tracker whose issues a test writes field by field: its cursor is the newest
 * `updatedAt` it returned, and it records every cursor it was asked from.
 */
class FakeTracker implements Pick<IssueTracker, "kind" | "sync" | "newComments"> {
  readonly kind = "itsaplan" as const;
  readonly issues = new Map<number, TrackerIssue>();
  readonly cursors: TrackerCursor[] = [];
  comments: TrackerComment[] = [];
  failWith: Error | null = null;

  put(number: number, fields: Partial<TrackerIssue>): void {
    this.issues.set(
      number,
      TrackerIssue.parse({
        projectId: "p1",
        tracker: "itsaplan",
        number,
        key: `CDEN-${number}`,
        title: `Issue ${number}`,
        state: "open",
        url: `https://plan.test/CDEN-${number}`,
        labels: [],
        author: "ann",
        body: null,
        comments: 0,
        createdAt: ts,
        updatedAt: ts,
        closedAt: null,
        sessionIds: [],
        ...this.issues.get(number),
        ...fields,
      }),
    );
  }

  async sync(_project: Project, cursor: TrackerCursor) {
    this.cursors.push(cursor);
    if (this.failWith) throw this.failWith;
    const issues = [...this.issues.values()].filter((i) => !cursor || i.updatedAt > cursor);
    const newest =
      issues
        .map((i) => i.updatedAt)
        .sort()
        .at(-1) ?? cursor;
    return { issues, cursor: newest, changed: issues.length > 0 };
  }

  async newComments() {
    return this.comments;
  }
}

let dir: string;
let database: Database;
let store: EventStore;
let tracker: FakeTracker;
let sync: TrackerSync;

const tracked = {
  kind: "itsaplan" as const,
  baseUrl: "https://plan.test",
  projectKey: "CDEN",
  identity: { itsaplanUserId: "u1", username: "codeden", actsAs: "pm" as const },
  missingLabels: "skip" as const,
};

function saveProject(tracker: Project["tracker"], repo?: string): void {
  const github = repo && {
    owner: "acme",
    repo,
    remoteUrl: `https://github.com/acme/${repo}.git`,
    defaultBranch: "main",
  };
  const project = Project.parse({
    id: "p1",
    kind: github ? "github" : "local",
    ...(github && { github }),
    name: "notes",
    slug: "notes",
    path: join(dir, "notes"),
    defaultBranch: "main",
    defaultProvider: null,
    autonomy: null,
    timezone: null,
    createdAt: ts,
    updatedAt: ts,
    archivedAt: null,
    tracker,
  });
  const known = database.db.select().from(projects).all().length > 0;
  store.append([
    { type: known ? "project.updated" : "project.created", sessionId: null, payload: { project } },
  ]);
}

function types(): string[] {
  return store.listAfter(0).map((e) => e.type);
}

const stored = () => new GithubStore(database.db).issues("p1", "all");

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codeden-tracker-sync-"));
  database = openDatabase(join(dir, "codeden.db"));
  store = new EventStore(database.db);
  tracker = new FakeTracker();
  sync = new TrackerSync({
    trackers: new TrackerRegistry([tracker as unknown as IssueTracker]),
    store: new GithubStore(database.db),
    events: store,
    projects: () => database.db.select().from(projects).all().map(rowToProject),
  });
  saveProject(tracked);
  tracker.put(1, { labels: ["bug"] });
});

afterEach(async () => {
  database.close();
  await removeTree(dir);
});

describe("TrackerSync", () => {
  it("imports silently with tracker.synced, then emits issue events from the cursor", async () => {
    await sync.syncProject("p1");
    expect(types()).toEqual(["project.created", "tracker.synced"]);
    expect(stored().map((i) => i.key)).toEqual(["CDEN-1"]);

    tracker.put(1, { labels: ["bug", "ready"], updatedAt: "2026-12-01T10:05:00.000Z" });
    tracker.put(2, {
      createdAt: "2026-12-01T10:06:00.000Z",
      updatedAt: "2026-12-01T10:06:00.000Z",
    });
    tracker.comments = [
      { id: 5, author: "bo", body: "on it", createdAt: ts, url: "https://plan.test/c/5" },
    ];
    tracker.put(1, { comments: 1, updatedAt: "2026-12-01T10:07:00.000Z" });
    await sync.syncProject("p1");
    expect(tracker.cursors).toEqual([null, ts]);
    expect(types().slice(2)).toEqual(["issue.labeled", "issue.commented", "issue.opened"]);
    const commented = store.listAfter(0).find((e) => e.type === "issue.commented");
    expect(commented?.payload).toMatchObject({ comments: [{ id: 5, fromCodeden: false }] });

    // Nothing new: no events, the cursor stays.
    await sync.syncProject("p1");
    expect(types()).toHaveLength(5);
    expect(tracker.cursors.at(-1)).toBe("2026-12-01T10:07:00.000Z");
  });

  it("doesn't poll a tracker kind whose sync is switched off", async () => {
    const off = new TrackerSync({
      trackers: new TrackerRegistry([tracker as unknown as IssueTracker]),
      store: new GithubStore(database.db),
      events: store,
      projects: () => database.db.select().from(projects).all().map(rowToProject),
      syncs: (kind) => kind !== "itsaplan",
    });
    await off.syncProject("p1");
    expect(tracker.cursors).toEqual([]);
    expect(types()).toEqual(["project.created"]);
  });

  it("keeps the synced issues when the project is left with no tracker", async () => {
    await sync.syncProject("p1");
    saveProject(null);
    expect(stored()).toHaveLength(1);
    await sync.syncProject("p1");
    expect(tracker.cursors).toEqual([null]);
  });

  it("stores each issue's stateType through the projection and its replay (CDEN-242)", async () => {
    tracker.put(1, { statusName: "Backlog", stateType: "backlog" });
    await sync.syncProject("p1");
    expect(stored()[0]?.stateType).toBe("backlog");
    tracker.put(1, {
      statusName: "In Progress",
      stateType: "started",
      updatedAt: "2026-12-01T10:05:00.000Z",
    });
    await sync.syncProject("p1");
    expect(types()).toContain("issue.updated");
    expect(stored()[0]?.stateType).toBe("started");
    const log = store.listAfter(0);
    database.close();
    database = openDatabase(join(dir, "replayed.db"));
    store = new EventStore(database.db);
    store.append(
      log.map(({ type, sessionId, payload }) => ({ type, sessionId, payload })) as never,
    );
    expect(stored()[0]?.stateType).toBe("started");
  });

  it("fills in the stateType of issues stored without one, silently and once (CDEN-241)", async () => {
    // Synced before the column existed: the stored row has no stateType.
    tracker.put(1, { statusName: "Backlog" });
    await sync.syncProject("p1");
    expect(stored()[0]?.stateType).toBeUndefined();
    const leaves = () =>
      schedule({
        issues: stored(),
        phases: [],
        options: { workAheadOfPhase: true, advancePhasesAutomatically: true },
        now: new Date(ts),
      }).leaves.map((l) => [l.key, l.eligible]);
    expect(leaves()).toEqual([["CDEN-1", true]]);

    // The upgraded tracker lists the unchanged issue again, now with its column's stateType.
    tracker.put(1, { stateType: "backlog" });
    const relist = () => {
      const github = new GithubStore(database.db);
      github.saveTrackerState("p1", {
        ...github.trackerState("p1"),
        tracker: "itsaplan",
        cursor: null,
      });
    };
    relist();
    await sync.syncProject("p1");
    expect(types()).toEqual(["project.created", "tracker.synced", "tracker.synced"]);
    expect(stored()[0]?.stateType).toBe("backlog");
    expect(leaves()).toEqual([["CDEN-1", false]]);

    // Run again: nothing left to fill in, no event.
    relist();
    await sync.syncProject("p1");
    expect(types()).toHaveLength(3);
  });

  it("leaves an issue stored again during the poll alone when filling in its stateType (CDEN-261)", async () => {
    tracker.put(1, { statusName: "Backlog" });
    tracker.put(2, {});
    await sync.syncProject("p1");
    expect(stored().map((i) => i.stateType)).toEqual([undefined, undefined]);

    // The upgrade sync lists issue 1 unchanged with its stateType, and issue 2 with a new comment.
    tracker.put(1, { stateType: "backlog" });
    tracker.put(2, { comments: 1, updatedAt: "2026-12-01T10:01:00.000Z" });
    const github = new GithubStore(database.db);
    github.saveTrackerState("p1", {
      ...github.trackerState("p1"),
      tracker: "itsaplan",
      cursor: null,
    });
    // While the sync reads issue 2's comments, a write path stores a newer version of issue 1.
    const newer = "2026-12-01T10:02:00.000Z";
    tracker.newComments = async () => {
      const prev = github.issue("p1", 1);
      if (!prev) throw new Error("issue 1 is not stored");
      const issue = { ...prev, title: "Renamed", stateType: "started" as const, updatedAt: newer };
      store.append([
        { type: "issue.updated", sessionId: null, payload: { issue, changes: ["title"] } },
      ]);
      return [];
    };
    await sync.syncProject("p1");
    expect(github.issue("p1", 1)).toMatchObject({
      title: "Renamed",
      stateType: "started",
      updatedAt: newer,
    });
    expect(types()).toEqual([
      "project.created",
      "tracker.synced",
      "issue.updated",
      "issue.updated",
    ]);

    // The next poll lists that newer version: already stored, so it isn't reported again.
    tracker.put(1, { title: "Renamed", stateType: "started", updatedAt: newer });
    await sync.syncProject("p1");
    expect(types()).toHaveLength(4);
  });

  it("replays tracker.synced into the issue projection", async () => {
    await sync.syncProject("p1");
    const log = store.listAfter(0);
    database.close();
    database = openDatabase(join(dir, "replayed.db"));
    store = new EventStore(database.db);
    store.append(
      log.map(({ type, sessionId, payload }) => ({ type, sessionId, payload })) as never,
    );
    expect(stored().map((i) => i.key)).toEqual(["CDEN-1"]);
  });

  it("skips a round while the itsaplan key is being changed: no lastError, no backoff (CDEN-112)", async () => {
    let clock = Date.parse(ts);
    const interval = 1_000;
    const timed = new TrackerSync({
      trackers: new TrackerRegistry([tracker as unknown as IssueTracker]),
      store: new GithubStore(database.db),
      events: store,
      projects: () => database.db.select().from(projects).all().map(rowToProject),
      intervalMs: interval,
      now: () => clock,
    });
    const github = new GithubStore(database.db);
    github.saveTrackerState("p1", {
      ...github.trackerState("p1"),
      tracker: "itsaplan",
      lastSyncAt: ts,
      lastError: "earlier failure",
    });
    const nextAt = () => Date.parse(timed.status("p1").nextSyncAt ?? "");

    tracker.failWith = new ServiceError(503, "itsaplan_reconnecting", "itsaplan is reconnecting");
    // Twice in a row: a backoff would double the second wait.
    for (const _ of [1, 2]) {
      await expect(timed.syncProject("p1")).rejects.toMatchObject({
        code: "itsaplan_reconnecting",
      });
      expect(timed.status("p1")).toMatchObject({ lastError: "earlier failure", lastSyncAt: ts });
      expect(nextAt()).toBe(clock + interval);
      clock += interval;
    }

    // The key is saved: the next sync works normally.
    tracker.failWith = null;
    await timed.syncProject("p1");
    expect(stored().map((i) => i.key)).toEqual(["CDEN-1"]);
    expect(timed.status("p1")).toMatchObject({
      lastError: null,
      lastSyncAt: new Date(clock).toISOString(),
    });
    expect(nextAt()).toBe(clock + interval);
  });
});

describe("TrackerSync across a source reset", () => {
  let tt: TestTracker;
  let cursors: TrackerCursor[];
  /** Run once while the next `sync` is in flight (before the tracker is read). */
  let during: (() => void) | null;
  let first: { number: number; key: string };

  beforeEach(() => {
    tt = new TestTracker();
    cursors = [];
    during = null;
    const read = tt.sync.bind(tt);
    tt.sync = async (project, cursor) => {
      cursors.push(cursor);
      const act = during;
      during = null;
      act?.();
      return read(project, cursor);
    };
    sync = new TrackerSync({
      trackers: new TrackerRegistry([tt]),
      store: new GithubStore(database.db),
      events: store,
      projects: () => database.db.select().from(projects).all().map(rowToProject),
    });
    first = tt.seed({ id: "p1" }, { title: "Issue 1", labels: ["bug"] });
  });

  it("resets and re-imports when the tracker's source changes, not for other settings", async () => {
    await sync.syncProject("p1");

    // Identity and missing labels don't change which issues are synced.
    saveProject({ ...tracked, identity: { ...tracked.identity, actsAs: "orchestrator" } });
    saveProject({ ...tracked, missingLabels: "create" });
    expect(stored()).toHaveLength(1);
    await sync.syncProject("p1");
    expect(cursors).toEqual([null, "1"]);

    // Another project key: the old issues go, and the next sync imports silently.
    saveProject({ ...tracked, projectKey: "OTHER" });
    expect(stored()).toHaveLength(0);
    await sync.syncProject("p1");
    expect(cursors.at(-1)).toBeNull();
    expect(types().filter((t) => t === "tracker.synced")).toHaveLength(2);
    expect(stored()).toHaveLength(1);

    // Another base URL (a trailing slash is the same one).
    saveProject({ ...tracked, projectKey: "OTHER", baseUrl: "https://plan.test/" });
    expect(stored()).toHaveLength(1);
    saveProject({ ...tracked, projectKey: "OTHER", baseUrl: "https://other.test" });
    expect(stored()).toHaveLength(0);
  });

  it("drops a sync whose project changed source while the tracker was read", async () => {
    during = () => saveProject({ ...tracked, projectKey: "OTHER" });
    await sync.syncProject("p1");
    expect(types()).not.toContain("tracker.synced");
    expect(stored()).toHaveLength(0);
    // Nothing was recorded, so the next sync imports from scratch.
    await sync.syncProject("p1");
    expect(cursors).toEqual([null, null]);
    expect(stored()).toHaveLength(1);
  });

  it("drops a poll that started before the project's repository changed", async () => {
    saveProject(tracked, "widgets");
    await sync.syncProject("p1");
    tt.touch({ id: "p1" }, first);

    // Another repository resets the itsaplan project's issues and cursor as well.
    during = () => saveProject(tracked, "gadgets");
    await sync.syncProject("p1");
    expect(types()).not.toContain("issue.updated");
    expect(stored()).toHaveLength(0);
    expect(new GithubStore(database.db).trackerState("p1").tracker).toBeNull();

    // The old cursor was not written back: the next sync imports from scratch.
    await sync.syncProject("p1");
    expect(cursors).toEqual([null, "1", null]);
    expect(stored()).toHaveLength(1);
  });

  it("drops a poll whose project changed source and back while the tracker was read (CDEN-79)", async () => {
    await sync.syncProject("p1");
    tt.touch({ id: "p1" }, first);

    // The key ends where it started, but the reset in between wiped the issues and cursor.
    during = () => {
      saveProject({ ...tracked, projectKey: "OTHER" });
      saveProject(tracked);
    };
    await sync.syncProject("p1");
    expect(types()).not.toContain("issue.updated");
    expect(stored()).toHaveLength(0);
    expect(new GithubStore(database.db).trackerState("p1").tracker).toBeNull();

    await sync.syncProject("p1");
    expect(cursors).toEqual([null, "1", null]);
    expect(stored()).toHaveLength(1);
  });
});
