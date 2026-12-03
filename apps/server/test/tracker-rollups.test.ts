import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  EventEnvelope,
  type GithubPr,
  type InboxItem,
  Project,
  type RawEventEnvelope,
} from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { applyProjection } from "../src/events/projector";
import { EventStore } from "../src/events/store";
import { GithubStore } from "../src/services/github/store";
import { MemorySecretStore } from "../src/services/secrets";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { TrackerStatusMoves } from "../src/services/trackers/status-moves";
import { TrackerSync } from "../src/services/trackers/sync";
import { TestTracker } from "../src/services/trackers/testing/test-tracker";
import {
  FAKE_ITSAPLAN_URL,
  FakeItsaplan,
  itsaplanProject,
  itsaplanTracker,
} from "./fakes/itsaplan";
import { removeTree } from "./support/remove-tree";

/**
 * CDEN-41: parents follow their children (FR-L6). A child that starts starts its parent; when
 * every child is closed the parent is completed with one summary comment (a canceled child is
 * noted, never blocking), level by level up the tree. Idempotent (NFR-5): simultaneous merges and
 * repeated events complete the parent once, and a replay of the log writes nothing. An open
 * checklist on the parent is never forced. Only trackers with subtasks and columns roll up.
 */

const ts = "2026-12-01T10:00:00.000Z";

/** Lets queued moves (`setImmediate`, then the fake's async fetch) run to the end. */
async function settle(): Promise<void> {
  for (let i = 0; i < 50; i++) await new Promise((r) => setImmediate(r));
}

describe("tracker rollups (CDEN-41)", () => {
  let dir: string;
  let database: Database;
  let events: EventStore;
  let fake: FakeItsaplan;
  let sync: TrackerSync;
  let moves: TrackerStatusMoves;
  let project: Project;
  const inbox = new Map<string, InboxItem>();
  /** While set, the tracker's writes wait for it: moves started meanwhile really overlap. */
  let writesHeld: Promise<void> | null = null;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "codeden-rollups-"));
    database = openDatabase(join(dir, "codeden.db"));
    events = new EventStore(database.db);
    fake = new FakeItsaplan();
    inbox.clear();
    writesHeld = null;
    const secrets = new MemorySecretStore();
    void secrets.set("itsaplan.token", fake.key);
    const tracker = new ItsaplanTracker({
      secrets,
      savedBaseUrl: () => FAKE_ITSAPLAN_URL,
      fetch: async (input, init) => {
        if (writesHeld && (init?.method ?? "GET") !== "GET") await writesHeld;
        return fake.fetch(input, init);
      },
    });
    const store = new GithubStore(database.db);
    const trackers = new TrackerRegistry([tracker]);
    project = Project.parse({
      id: itsaplanProject(fake).id,
      kind: "local",
      name: "plan",
      slug: "plan",
      path: join(dir, "plan"),
      defaultBranch: "main",
      defaultProvider: null,
      autonomy: null,
      timezone: null,
      createdAt: ts,
      updatedAt: ts,
      archivedAt: null,
      tracker: itsaplanTracker(fake),
    });
    sync = new TrackerSync({ trackers, store, events, projects: () => [project] });
    moves = new TrackerStatusMoves({
      events,
      trackers,
      projects: { get: () => project },
      store,
      rollups: store,
      inbox: {
        find: (id) => inbox.get(id),
        put: (item) => {
          inbox.set(item.id, item);
          return item;
        },
      },
    });
    moves.start();
    events.append([{ type: "project.created", sessionId: null, payload: { project } }]);
  });

  afterEach(async () => {
    moves.stop();
    database.close();
    await removeTree(dir);
  });

  /** Sync and let the moves it caused land, `rounds` times (one tree level each). */
  const syncNow = async (rounds = 1) => {
    for (let i = 0; i < rounds; i++) {
      await sync.syncProject(project.id);
      await settle();
    }
  };
  const stateOf = (id: number) =>
    fake.project.columns.find((c) => c.id === fake.issues.get(id)?.columnId)?.stateType;
  const move = (id: number, stateType: string) =>
    fake.touch(id, (i) => (i.columnId = fake.column(stateType)));
  const commentsOn = (id: number) =>
    fake.entries.filter((e) => e.issueId === id && e.kind === "comment").map((e) => e.body ?? "");
  const childOf = (parentId: number, title: string) => {
    const child = fake.addIssue({ title });
    fake.touch(child.id, (i) => (i.parentId = parentId));
    return child;
  };
  const key = (n: number) => `${fake.projectKey}-${n}`;
  const writes = () => fake.requests.filter((r) => !r.startsWith("GET "));

  it("starts the parent with its first child, then completes it once with a summary", async () => {
    const epic = fake.addIssue({ title: "Epic" });
    const a = childOf(epic.id, "Child A");
    const b = childOf(epic.id, "Child B");
    const c = childOf(epic.id, "Child C");
    await syncNow();

    move(a.id, "started");
    await syncNow();
    expect(stateOf(epic.id)).toBe("started");
    move(b.id, "started");
    await syncNow();
    expect(stateOf(epic.id)).toBe("started");
    expect(commentsOn(epic.id)).toEqual([]); // a start comments nothing

    // A's PR merged; C canceled: it is noted but doesn't hold the epic open.
    const pr: GithubPr = mergedPr(41, `Fixes ${key(a.sequenceNumber)}`);
    events.append([{ type: "pr.merged", sessionId: null, payload: { pr } }]);
    move(a.id, "completed");
    move(c.id, "canceled");
    await syncNow();
    expect(stateOf(epic.id)).toBe("started");

    move(b.id, "completed");
    await syncNow();
    expect(stateOf(epic.id)).toBe("completed");
    const [summary, ...more] = commentsOn(epic.id);
    expect(more).toEqual([]);
    expect(summary).toContain(`- ${key(a.sequenceNumber)} Child A: [#41](${pr.url})`);
    expect(summary).toContain(`- ${key(b.sequenceNumber)} Child B: no merged PR`);
    expect(summary).toContain(`- ${key(c.sequenceNumber)} Child C: canceled, not counted`);

    // Later syncs and the epic's own completion event write nothing more.
    const before = writes().length;
    await syncNow(2);
    expect(writes()).toHaveLength(before);

    // Replaying the log into an empty database projects it again and writes nothing to the tracker.
    const rebuilt = openDatabase(join(dir, "rebuilt.db"));
    try {
      rebuilt.db.transaction((tx) => {
        for (const raw of events.listAfter(0, 100_000))
          applyProjection(tx, EventEnvelope.parse(raw));
      });
      await settle();
      expect(writes()).toHaveLength(before);
      expect(commentsOn(epic.id)).toHaveLength(1);
    } finally {
      rebuilt.close();
    }
  });

  it("two simultaneous merges complete the parent once", async () => {
    const epic = fake.addIssue({ title: "Epic" });
    const a = childOf(epic.id, "Child A");
    const b = childOf(epic.id, "Child B");
    move(epic.id, "started");
    await syncNow();

    // Hold the tracker's writes, so every move below has read the epic as started before any
    // of them can write: without the parent's queue each would complete it and comment.
    let release = () => {};
    writesHeld = new Promise<void>((r) => {
      release = r;
    });
    move(a.id, "completed");
    move(b.id, "completed");
    await sync.syncProject(project.id); // the sync's own children_completed (subscribed)
    const done = events.listAfter(0, 100_000).filter((e) => e.type === "issue.children_completed");
    expect(done).toHaveLength(1);
    // Two more deliveries of it, independent of the first (a second merge's follow-up, a retry).
    moves.onEvents(done as RawEventEnvelope[]);
    moves.onEvents(done as RawEventEnvelope[]);
    await settle();
    expect(stateOf(epic.id)).toBe("started"); // all three are in flight, none has written
    writesHeld = null;
    release();
    await settle();

    expect(stateOf(epic.id)).toBe("completed");
    expect(commentsOn(epic.id)).toHaveLength(1);
    expect(
      writes().filter((r) => r.startsWith("PATCH") && r.endsWith(`/issues/${epic.id}`)),
    ).toHaveLength(1);
  });

  it("leaves a parent whose children were all canceled as it was", async () => {
    const epic = fake.addIssue({ title: "Epic" });
    const a = childOf(epic.id, "Child A");
    const b = childOf(epic.id, "Child B");
    move(epic.id, "started");
    await syncNow();

    move(a.id, "canceled");
    move(b.id, "canceled");
    await syncNow();
    expect(events.listAfter(0, 100_000).map((e) => e.type)).toContain("issue.children_completed");
    expect(stateOf(epic.id)).toBe("started");
    expect(commentsOn(epic.id)).toEqual([]);
  });

  it("doesn't complete a parent whose child reopened before the move ran", async () => {
    const epic = fake.addIssue({ title: "Epic" });
    const a = childOf(epic.id, "Child A");
    move(epic.id, "started");
    await syncNow();

    // The child closes and reopens before the move for its children_completed gets to run.
    moves.stop();
    move(a.id, "completed");
    await syncNow();
    move(a.id, "started");
    await syncNow();
    const done = events.listAfter(0, 100_000).filter((e) => e.type === "issue.children_completed");
    expect(done).toHaveLength(1);
    moves.onEvents(done as RawEventEnvelope[]);
    await settle();
    expect(stateOf(epic.id)).toBe("started");
    expect(commentsOn(epic.id)).toEqual([]);
  });

  it.each(["completed", "canceled"])(
    "a child starting never moves a %s parent back",
    async (finished) => {
      const epic = fake.addIssue({ title: "Epic" });
      const a = childOf(epic.id, "Child A");
      childOf(epic.id, "Child B");
      move(epic.id, finished);
      await syncNow();

      move(a.id, "started");
      await syncNow();
      expect(
        events.listAfter(0, 100_000).filter((e) => e.type === "issue.status_changed"),
      ).not.toEqual([]);
      expect(stateOf(epic.id)).toBe(finished);
      expect(writes().filter((r) => r.endsWith(`/issues/${epic.id}`))).toEqual([]);
    },
  );

  it("rolls up through 8 levels, one level per sync", async () => {
    const chain = [fake.addIssue({ title: "Level 1" })];
    for (let level = 2; level <= 8; level++) {
      chain.push(childOf(chain[chain.length - 1]?.id ?? 0, `Level ${level}`));
    }
    const leaf = chain[7];
    if (!leaf) throw new Error("no leaf");
    await syncNow();

    move(leaf.id, "started");
    await syncNow(8);
    expect(chain.map((i) => stateOf(i.id))).toEqual(Array(8).fill("started"));

    move(leaf.id, "completed");
    await syncNow(8);
    expect(chain.map((i) => stateOf(i.id))).toEqual(Array(8).fill("completed"));
    for (const parent of chain.slice(0, 7)) expect(commentsOn(parent.id)).toHaveLength(1);
  });

  it("leaves a parent with an open checklist started: one comment and inbox item, never forced", async () => {
    const epic = fake.addIssue({ title: "Epic" });
    const a = childOf(epic.id, "Child A");
    fake.addChecklist(epic.id, ["Release notes"]);
    move(epic.id, "started");
    await syncNow();

    move(a.id, "completed");
    await syncNow();
    expect(stateOf(epic.id)).toBe("started");
    const [comment, ...more] = commentsOn(epic.id);
    expect(more).toEqual([]);
    expect(comment).toContain(`All of ${key(epic.sequenceNumber)}'s subtasks are done, but`);
    expect(comment).toContain("still has open checklist items");
    expect(
      inbox.get(`inbox:tracker-checklist:${project.id}:${key(epic.sequenceNumber)}`),
    ).toMatchObject({ status: "open" });

    // The event again: still not forced, and nothing said twice.
    const done = events.listAfter(0, 100_000).filter((e) => e.type === "issue.children_completed");
    moves.onEvents(done as RawEventEnvelope[]);
    await settle();
    expect(stateOf(epic.id)).toBe("started");
    expect(commentsOn(epic.id)).toHaveLength(1);
  });
});

describe("tracker rollups only where the tracker has subtasks and columns (FR-S2, NFR-3)", () => {
  it.each([
    ["no hierarchy", { hierarchy: 0 }],
    ["no status columns (GitHub Issues)", { statusColumns: false, hierarchy: 0 }],
  ])("%s: parents are never moved", async (_name, capabilities) => {
    const tracker = new TestTracker({ capabilities });
    const project = Project.parse({
      id: "p-tt",
      kind: "local",
      name: "tt",
      slug: "tt",
      path: "/tmp/tt",
      defaultBranch: "main",
      defaultProvider: null,
      autonomy: null,
      timezone: null,
      createdAt: ts,
      updatedAt: ts,
      archivedAt: null,
    });
    const parent = tracker.seed(project, { title: "Epic", stateType: "started" });
    const child = tracker.seed(project, { title: "Child", stateType: "completed" });
    const issue = await tracker.getIssue(project, parent);
    const done = { ...(await tracker.getIssue(project, child)), parentKey: parent.key };
    const store = {
      issue: (_p: string, n: number) => (n === parent.number ? { key: parent.key } : undefined),
      issues: () => [done],
      prs: () => [],
    };
    const moves = new TrackerStatusMoves({
      trackers: { forProject: () => tracker },
      projects: { get: () => project },
      store,
      rollups: store,
      inbox: { find: () => undefined, put: (i) => i },
    });
    const lifecycle = (type: string, payload: unknown) =>
      ({ seq: 1, ts, type, sessionId: null, payload }) as RawEventEnvelope;
    moves.onEvents([
      lifecycle("issue.status_changed", {
        issue: { ...issue, key: child.key, number: child.number, parentKey: parent.key },
        status: "In Progress",
        stateType: "started",
        previousStatus: "Todo",
      }),
      lifecycle("issue.children_completed", { issue, by: child.key }),
    ]);
    await settle();
    expect(tracker.stateTypeOf(project, parent)).toBe("started");
    expect((await tracker.getIssue(project, parent)).recentComments).toEqual([]);
  });
});

function mergedPr(number: number, closing: string): GithubPr {
  return {
    id: `p-itsaplan:${number}`,
    projectId: "p-itsaplan",
    number,
    title: "feat: export",
    state: "merged",
    url: `https://github.com/acme/app/pull/${number}`,
    author: "codeden",
    headBranch: "codeden/export",
    baseBranch: "main",
    headSha: "abc",
    checks: { state: "success", total: 0, passed: 0, failed: 0, pending: 0, checks: [] },
    reviewDecision: "none",
    reviews: [],
    mergeable: "unknown",
    linkedIssues: [],
    requestedReviewers: [],
    commits: [{ sha: "abc", message: "Add the export" }],
    closingLines: [closing],
    sessionId: null,
    createdAt: ts,
    updatedAt: ts,
    mergedAt: ts,
    closedAt: ts,
  };
}
