import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Automation,
  EventEnvelope,
  type GithubIssue,
  Project,
  type RawEventEnvelope,
} from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { rowToProject } from "../src/db/rows";
import { projects } from "../src/db/schema";
import { applyProjection } from "../src/events/projector";
import { EventStore } from "../src/events/store";
import { triggerEvents, triggerMatches } from "../src/services/automations/event-triggers";
import { GithubStore } from "../src/services/github/store";
import { MemorySecretStore } from "../src/services/secrets";
import { lifecycleChanges } from "../src/services/trackers/github/diff";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { TrackerSync } from "../src/services/trackers/sync";
import {
  FAKE_ITSAPLAN_URL,
  FakeItsaplan,
  itsaplanProject,
  itsaplanTracker,
} from "./fakes/itsaplan";
import { removeTree } from "./support/remove-tree";

/**
 * CDEN-40: the lifecycle events (FR-L5). `issue.status_changed`, `issue.unblocked` and
 * `issue.children_completed` are derived from the projected rows when an issue event is
 * appended (a partner's row changes without an event of its own), exactly once, and a replay of
 * the log derives the same ones. GitHub issues derive none.
 */

const DERIVED = new Set(["issue.status_changed", "issue.unblocked", "issue.children_completed"]);

describe("lifecycle events (CDEN-40)", () => {
  let dir: string;
  let database: Database;
  let events: EventStore;
  let fake: FakeItsaplan;
  let sync: TrackerSync;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "codeden-lifecycle-events-"));
    database = openDatabase(join(dir, "codeden.db"));
    events = new EventStore(database.db);
    fake = new FakeItsaplan();
    const secrets = new MemorySecretStore();
    void secrets.set("itsaplan.token", fake.key);
    const tracker = new ItsaplanTracker({
      secrets,
      savedBaseUrl: () => FAKE_ITSAPLAN_URL,
      fetch: fake.fetch,
    });
    sync = new TrackerSync({
      trackers: new TrackerRegistry([tracker]),
      store: new GithubStore(database.db),
      events,
      projects: () => database.db.select().from(projects).all().map(rowToProject),
    });
    const project = Project.parse({
      id: itsaplanProject(fake).id,
      kind: "local",
      name: "plan",
      slug: "plan",
      path: join(dir, "plan"),
      defaultBranch: "main",
      defaultProvider: null,
      autonomy: null,
      timezone: null,
      createdAt: "2026-12-01T00:00:00.000Z",
      updatedAt: "2026-12-01T00:00:00.000Z",
      archivedAt: null,
      tracker: itsaplanTracker(fake),
    });
    events.append([{ type: "project.created", sessionId: null, payload: { project } }]);
  });

  afterEach(async () => {
    database.close();
    await removeTree(dir);
  });

  const projectId = () => itsaplanProject(fake).id;
  const key = (n: number) => `${fake.projectKey}-${n}`;
  const derived = () =>
    events
      .listAfter(0, 100_000)
      .filter((e) => DERIVED.has(e.type))
      .map((e) => {
        const p = e.payload as { issue: GithubIssue; by?: string; status?: string };
        return [e.type, p.issue.key, p.by ?? p.status];
      });
  const close = (id: number) => fake.touch(id, (i) => (i.columnId = fake.column("completed")));
  const syncNow = () => sync.syncProject(projectId());

  it("derives status_changed, unblocked and children_completed once each", async () => {
    const epic = fake.addIssue({ title: "Epic" });
    const a = fake.addIssue({ title: "Blocker A" });
    const b = fake.addIssue({ title: "Blocker B" });
    const child = fake.addIssue({ title: "Child" });
    const sibling = fake.addIssue({ title: "Sibling" });
    fake.touch(child.id, (i) => (i.parentId = epic.id));
    fake.touch(sibling.id, (i) => (i.parentId = epic.id));
    fake.linkIssues(a.id, child.id, "blocks");
    fake.linkIssues(b.id, child.id, "blocks");
    await syncNow(); // the silent first import derives nothing
    expect(derived()).toEqual([]);

    // A status move carries the column's name and stateType.
    fake.touch(child.id, (i) => (i.columnId = fake.column("started")));
    await syncNow();
    const moved = events.listAfter(0, 100_000).find((e) => e.type === "issue.status_changed");
    expect(moved?.payload).toMatchObject({
      issue: { key: key(child.sequenceNumber) },
      status: "In Progress",
      stateType: "started",
      previousStatus: "Backlog",
    });

    // One of two blockers closes: still blocked. The second closes: unblocked, by it.
    close(a.id);
    await syncNow();
    expect(derived().filter(([t]) => t === "issue.unblocked")).toEqual([]);
    close(b.id);
    await syncNow();
    expect(derived().filter(([t]) => t === "issue.unblocked")).toEqual([
      ["issue.unblocked", key(child.sequenceNumber), key(b.sequenceNumber)],
    ]);

    // One of two children closes: nothing. The last one closes: children_completed.
    close(child.id);
    await syncNow();
    expect(derived().filter(([t]) => t === "issue.children_completed")).toEqual([]);
    close(sibling.id);
    await syncNow();
    expect(derived().filter(([t]) => t === "issue.children_completed")).toHaveLength(1);
    expect(derived().find(([t]) => t === "issue.children_completed")?.[1]).toBe(
      key(epic.sequenceNumber),
    );

    // Idle syncs and the epic's own later event add nothing more.
    const before = derived();
    fake.touch(epic.id, (i) => (i.title = "Epic, renamed"));
    await syncNow();
    await syncNow();
    expect(derived()).toEqual(before);
  });

  it("a replay of the log derives the same events, and none twice", async () => {
    const epic = fake.addIssue({ title: "Epic" });
    const blocker = fake.addIssue({ title: "Blocker" });
    const child = fake.addIssue({ title: "Child" });
    fake.touch(child.id, (i) => (i.parentId = epic.id));
    await syncNow();
    fake.linkIssues(blocker.id, child.id, "blocks");
    fake.touch(child.id, (i) => (i.columnId = fake.column("started")));
    await syncNow();
    close(blocker.id);
    await syncNow();
    close(child.id);
    await syncNow();

    const log = events.listAfter(0, 100_000);
    const stored = log.filter((e) => DERIVED.has(e.type));
    expect(stored.map((e) => e.type).sort()).toEqual([
      "issue.children_completed",
      "issue.status_changed", // child started
      "issue.status_changed", // blocker done
      "issue.status_changed", // child done
      "issue.unblocked",
    ]);

    // Replay into an empty database: each source event derives what was stored right after it,
    // and the stored derived events project nothing and derive nothing.
    const rebuilt = openDatabase(join(dir, "rebuilt.db"));
    try {
      const replayed: Array<{ type: string; payload: unknown }> = [];
      rebuilt.db.transaction((tx) => {
        for (const raw of log) {
          const out = applyProjection(tx, EventEnvelope.parse(raw));
          if (DERIVED.has(raw.type)) expect(out).toEqual([]);
          else replayed.push(...out.map((e) => ({ type: e.type, payload: e.payload })));
        }
      });
      expect(replayed).toEqual(stored.map((e) => ({ type: e.type, payload: e.payload })));
      expect(new GithubStore(rebuilt.db).issue(projectId(), epic.sequenceNumber)).toEqual(
        new GithubStore(database.db).issue(projectId(), epic.sequenceNumber),
      );
    } finally {
      rebuilt.close();
    }
  });
});

describe("GitHub issues keep today's events (NFR-3)", () => {
  it("derives no lifecycle events from GitHub issue events", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codeden-lifecycle-gh-"));
    const database = openDatabase(join(dir, "codeden.db"));
    try {
      const events = new EventStore(database.db);
      const issue: GithubIssue = {
        projectId: "p-gh",
        tracker: "github",
        number: 1,
        key: "#1",
        title: "Bug",
        state: "open",
        url: "https://github.com/o/r/issues/1",
        labels: [],
        author: "octocat",
        body: null,
        comments: 0,
        createdAt: "2026-12-01T00:00:00.000Z",
        updatedAt: "2026-12-01T00:00:00.000Z",
        closedAt: null,
        sessionIds: [],
      };
      events.append([{ type: "issue.opened", sessionId: null, payload: { issue } }]);
      const closed = { ...issue, state: "closed" as const, closedAt: issue.createdAt };
      const out = events.append([
        { type: "issue.updated", sessionId: null, payload: { issue: closed, changes: ["state"] } },
      ]);
      expect(out.map((e) => e.type)).toEqual(["issue.updated"]);
    } finally {
      database.close();
      await removeTree(dir);
    }
  });
});

describe("lifecycle triggers and changes (CDEN-40)", () => {
  const issue = {
    projectId: "p1",
    tracker: "itsaplan",
    number: 7,
    key: "CDEN-7",
    title: "Child",
    state: "open",
    url: "https://plan.example.com/team/issue/CDEN-7",
    labels: ["api"],
    author: "patrick",
    body: null,
    comments: 0,
    createdAt: "2026-12-01T00:00:00.000Z",
    updatedAt: "2026-12-01T00:00:00.000Z",
    closedAt: null,
    sessionIds: [],
  } satisfies GithubIssue;

  it("turns each lifecycle event into its automation trigger", () => {
    const raw = (type: string, payload: unknown, seq: number): RawEventEnvelope => ({
      seq,
      sessionId: null,
      type,
      payload,
      ts: "2026-12-03T10:00:00.000Z",
    });
    const fired = triggerEvents(
      [
        raw(
          "issue.status_changed",
          { issue, status: "Done", stateType: "completed", previousStatus: "Todo" },
          1,
        ),
        raw("issue.unblocked", { issue, by: "CDEN-3" }, 2),
        raw("issue.children_completed", { issue, by: "CDEN-8" }, 3),
      ],
      () => undefined,
    );
    expect(fired.map((t) => [t.event, t.projectId, t.vars["issue.number"], t.labels])).toEqual([
      ["issue.status_changed", "p1", "7", ["api"]],
      ["issue.unblocked", "p1", "7", ["api"]],
      ["issue.children_completed", "p1", "7", ["api"]],
    ]);
    const automation = {
      trigger: { type: "event", event: "issue.unblocked", filter: { labels: ["api"] } },
    } as Automation;
    const project = { tracker: { kind: "itsaplan" as const } };
    expect(fired.map((t) => triggerMatches(automation, t, project))).toEqual([false, true, false]);
  });

  it("names status, parent, phase, blockedBy and checklist in issue.updated changes", () => {
    const next: GithubIssue = {
      ...issue,
      statusName: "Done",
      parentKey: "CDEN-1",
      phase: { id: "c2", name: "Cycle 2", startsAt: null, endsAt: null },
      blockedBy: ["CDEN-3"],
      checklist: { done: 1, total: 2 },
    };
    const prev: GithubIssue = {
      ...next,
      statusName: "Todo",
      parentKey: null,
      phase: null,
      blockedBy: [],
      checklist: null,
    };
    expect(lifecycleChanges(prev, next)).toEqual(
      expect.arrayContaining(["status", "parent", "phase", "blockedBy", "checklist"]),
    );
  });
});
