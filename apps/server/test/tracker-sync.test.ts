import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Project, type TrackerComment, TrackerIssue } from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { rowToProject } from "../src/db/rows";
import { projects } from "../src/db/schema";
import { EventStore } from "../src/events/store";
import { GithubStore } from "../src/services/github/store";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { TrackerSync } from "../src/services/trackers/sync";
import type { IssueTracker, TrackerCursor } from "../src/services/trackers/types";
import { removeTree } from "./support/remove-tree";

const ts = "2026-12-01T10:00:00.000Z";

/**
 * A minimal in-memory tracker for the sync loop only (the shared `TestTracker` is CDEN-18): its
 * cursor is the newest `updatedAt` it returned, and it records every cursor it was asked from.
 */
class FakeTracker implements Pick<IssueTracker, "kind" | "sync" | "newComments"> {
  readonly kind = "itsaplan" as const;
  readonly issues = new Map<number, TrackerIssue>();
  readonly cursors: TrackerCursor[] = [];
  comments: TrackerComment[] = [];
  /** Resolved before `sync` returns, to act while a sync is in flight. */
  during: (() => void) | null = null;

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
    this.during?.();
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

function saveProject(tracker: Project["tracker"]): void {
  const project = Project.parse({
    id: "p1",
    kind: "local",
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

  it("resets and re-imports when the tracker's source changes, not for other settings", async () => {
    await sync.syncProject("p1");

    // Identity and missing labels don't change which issues are synced.
    saveProject({ ...tracked, identity: { ...tracked.identity, actsAs: "orchestrator" } });
    saveProject({ ...tracked, missingLabels: "create" });
    expect(stored()).toHaveLength(1);
    await sync.syncProject("p1");
    expect(tracker.cursors).toEqual([null, ts]);

    // Another project key: the old issues go, and the next sync imports silently.
    saveProject({ ...tracked, projectKey: "OTHER" });
    expect(stored()).toHaveLength(0);
    await sync.syncProject("p1");
    expect(tracker.cursors.at(-1)).toBeNull();
    expect(types().filter((t) => t === "tracker.synced")).toHaveLength(2);
    expect(stored()).toHaveLength(1);

    // Another base URL (a trailing slash is the same one).
    saveProject({ ...tracked, projectKey: "OTHER", baseUrl: "https://plan.test/" });
    expect(stored()).toHaveLength(1);
    saveProject({ ...tracked, projectKey: "OTHER", baseUrl: "https://other.test" });
    expect(stored()).toHaveLength(0);
  });

  it("keeps the synced issues when the project is left with no tracker", async () => {
    await sync.syncProject("p1");
    saveProject(null);
    expect(stored()).toHaveLength(1);
    await sync.syncProject("p1");
    expect(tracker.cursors).toEqual([null]);
  });

  it("drops a sync whose project changed source while the tracker was read", async () => {
    tracker.during = () => {
      tracker.during = null;
      saveProject({ ...tracked, projectKey: "OTHER" });
    };
    await sync.syncProject("p1");
    expect(types()).not.toContain("tracker.synced");
    expect(stored()).toHaveLength(0);
    // Nothing was recorded, so the next sync imports from scratch.
    await sync.syncProject("p1");
    expect(tracker.cursors).toEqual([null, null]);
    expect(stored()).toHaveLength(1);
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
});
