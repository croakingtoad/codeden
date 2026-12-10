import { readFileSync } from "node:fs";
import { Project, type TrackerIssue } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { ServiceError } from "../src/services/errors";
import { ItsaplanRateLimitError } from "../src/services/trackers/itsaplan/client";
import { RECONCILE_INTERVAL_MS } from "../src/services/trackers/itsaplan/deletions";
import type { ItsaplanIssue, ItsaplanProject } from "../src/services/trackers/itsaplan/map";
import {
  ISSUE_READ_CONCURRENCY,
  ItsaplanSync,
  PAGE_SIZE,
} from "../src/services/trackers/itsaplan/sync";

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/itsaplan/${name}`, import.meta.url), "utf8"));

// The live project (id 8, team `team`, label `found-by-agent` id 13, user qwenny) and a list row.
const projectRaw: ItsaplanProject = fixture("project.json").response.body;
const row: ItsaplanIssue = fixture("issues-list.json").response.body[0];
const QWENNY = "19055cdf-2eef-48b5-ba75-be215b08cf73";
const GARY = projectRaw.assignees.find((a) => a.username === "gary")?.userId ?? "";
const T1 = "2026-12-01T10:00:00.000Z";
const T2 = "2026-12-01T11:00:00.000Z";

const project = Project.parse({
  id: "p1",
  kind: "local",
  name: "codeden",
  slug: "codeden",
  path: "/tmp/codeden",
  defaultBranch: "main",
  defaultProvider: null,
  autonomy: null,
  timezone: null,
  createdAt: T1,
  updatedAt: T1,
  archivedAt: null,
  tracker: {
    kind: "itsaplan",
    baseUrl: "https://plan.example.com",
    projectKey: "CDEN",
    identity: { itsaplanUserId: QWENNY, username: "qwenny", actsAs: "pm" },
    missingLabels: "skip",
  },
});

type Query = Record<string, string | number | boolean | undefined>;
interface Comment {
  id: number;
  replyToId: number | null;
  createdAt: string;
  actorUserId: string | null;
  actorName?: string;
  body?: string;
}

/** An in-memory itsaplan answering the read routes the sync uses, as the fixtures show them. */
class FakeItsaplan {
  rev = "1";
  /** `issue:<id>` markers; "0" (never changed) when absent. */
  readonly issueRevs = new Map<number, string>();
  issues: ItsaplanIssue[] = [];
  /** Deleted issues the board still lists: a deletion it doesn't show yet (CDEN-160). */
  boardGhosts: ItsaplanIssue[] = [];
  /** An itsaplan from before 2026-11-30: its board rows carry no links or checklists. */
  oldBoard = false;
  project: ItsaplanProject = structuredClone(projectRaw);
  comments = new Map<number, Comment[]>();
  readonly calls: Array<{ path: string; query?: Query }> = [];
  /** Runs once, just before the next archive read: a change racing the sync. */
  beforeArchivedRead?: () => void;
  /** Calls answered until the rate limit is hit; every call after that gets a 429. */
  quota = Number.POSITIVE_INFINITY;
  /** The calls refused with a 429. */
  readonly limited: string[] = [];
  /** An error the single-issue read (`/issues/:id`) answers instead, by id. */
  readonly readErrors = new Map<number, Error>();
  /** Ids the listing leaves out (an index lagging), though their own read still finds them. */
  readonly unlisted = new Set<number>();

  issue(id: number, patch: Partial<ItsaplanIssue> = {}): void {
    this.issues = this.issues.filter((i) => i.id !== id);
    this.issues.push({ ...row, id, sequenceNumber: id, identifier: `CDEN-${id}`, ...patch });
  }

  readonly get = async <T>(path: string, query?: Query): Promise<T> => {
    if (this.quota <= 0) {
      this.limited.push(path);
      throw new ItsaplanRateLimitError(Date.parse(T2));
    }
    this.quota--;
    this.calls.push({ path, query });
    return this.answer(path, query) as T;
  };

  private answer(path: string, query: Query = {}): unknown {
    if (path === "/projects/CDEN") return structuredClone(this.project);
    if (path === "/sync/rev") {
      const scopes = String(query.scopes).split(",");
      const rev = (scope: string) =>
        scope.startsWith("issue:") ? (this.issueRevs.get(Number(scope.slice(6))) ?? "0") : this.rev;
      return { revs: Object.fromEntries(scopes.map((scope) => [scope, rev(scope)])) };
    }
    if (path === "/projects/CDEN/issues/board") {
      const board = [...this.issues.filter((i) => !i.archivedAt), ...this.boardGhosts];
      if (this.oldBoard) return { issues: board.map(({ links: _, checklists: __, ...i }) => i) };
      return {
        issues: board.map((i) => ({
          ...i,
          links: (i.links ?? []).map((l, n) => ({
            id: n + 1,
            relation: l.kind,
            issueId: l.issue.id,
          })),
          checklists: i.checklists ?? [],
        })),
      };
    }
    if (path === "/projects/CDEN/issues/archived") {
      this.beforeArchivedRead?.();
      this.beforeArchivedRead = undefined;
      return this.issues.filter((i) => i.archivedAt);
    }
    if (path === "/projects/CDEN/issues") {
      const from = query.updatedFrom as string | undefined;
      return this.issues
        .filter((i) => query.includeArchived === true || !i.archivedAt)
        .filter((i) => !this.unlisted.has(i.id))
        .filter((i) => !from || i.updatedAt >= from)
        .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id - b.id)
        .slice(0, Number(query.limit ?? 50));
    }
    const byNumber = /^\/projects\/CDEN\/issues\/(\d+)$/.exec(path);
    if (byNumber) return this.issues.find((i) => i.sequenceNumber === Number(byNumber[1]));
    const byId = /^\/issues\/(\d+)$/.exec(path);
    if (byId) {
      const error = this.readErrors.get(Number(byId[1]));
      if (error) throw error;
      const found = this.issues.find((i) => i.id === Number(byId[1]));
      if (!found) throw new ServiceError(404, "itsaplan_not_found", "not found");
      return found;
    }
    const counts = /^\/issues\/(\d+)\/feed\/counts$/.exec(path);
    if (counts) return { comments: this.comments.get(Number(counts[1]))?.length ?? 0 };
    const feed = /^\/issues\/(\d+)\/feed$/.exec(path);
    if (feed && query.filter === "history") {
      return {
        items: [{ id: 1, kind: "activity", action: "created", actorUserId: QWENNY }],
        nextCursor: null,
      };
    }
    if (feed && query.filter === "comments") {
      // One page per call: two top-level comments with their replies after them.
      const all = this.comments.get(Number(feed[1])) ?? [];
      const top = all.filter((c) => c.replyToId === null);
      const start = query.cursor ? JSON.parse(String(query.cursor)).index : 0;
      const pageTop = top.slice(start, start + 2);
      const replies = all.filter((c) => pageTop.some((t) => t.id === c.replyToId));
      const items = [...pageTop, ...replies].map((c) => ({
        ...c,
        kind: "comment",
        action: null,
        actorName: c.actorName ?? "Someone",
        body: c.body ?? `comment ${c.id}`,
      }));
      const more = start + 2 < top.length;
      return { items, nextCursor: more ? { index: start + 2 } : null };
    }
    throw new Error(`unexpected GET ${path}`);
  }

  listCalls() {
    return this.calls.filter((c) => c.path === "/projects/CDEN/issues").map((c) => c.query);
  }
}

function setup() {
  const fake = new FakeItsaplan();
  const sync = new ItsaplanSync({ client: fake, webBaseUrl: "https://plan.example.com" });
  return { fake, sync };
}

describe("ItsaplanSync.sync", () => {
  it("imports every issue first with its real comment count and creator, validated", async () => {
    const { fake, sync } = setup();
    fake.issue(1, { updatedAt: T1, labelIds: [13] });
    fake.comments.set(1, [{ id: 7, replyToId: null, createdAt: T1, actorUserId: null }]);
    const result = await sync.sync(project, null);
    expect(result.changed).toBe(true);
    expect(result.issues).toMatchObject([
      { key: "CDEN-1", comments: 1, author: "qwenny", labels: ["found-by-agent"] },
    ]);
    expect(fake.listCalls()).toEqual([
      {
        sort: "updated",
        dir: "asc",
        limit: PAGE_SIZE,
        updatedFrom: undefined,
        includeArchived: true,
      },
    ]);
    expect(JSON.parse(result.cursor ?? "")).toEqual({
      rev: "1",
      updatedAt: T1,
      ids: [1],
      archived: [],
      issueRevs: { "1": "0" },
      issueRevsFrom: "board",
      closedRevs: {},
      numbers: { "1": 1 },
      reconciledAt: expect.any(String),
      stateTypes: true,
    });
  });

  it("costs one sync/rev call while the board marker is unchanged", async () => {
    const { fake, sync } = setup();
    fake.issue(1, { updatedAt: T1 });
    const first = await sync.sync(project, null);
    fake.calls.length = 0;
    const again = await sync.sync(project, first.cursor);
    expect(again).toEqual({ issues: [], cursor: first.cursor, changed: false });
    expect(fake.calls.map((c) => c.path)).toEqual(["/sync/rev"]);
    expect(fake.calls[0]?.query).toEqual({ scopes: "board:8" });
  });

  it("lists from the cursor and skips the boundary issues it already took", async () => {
    const { fake, sync } = setup();
    fake.issue(1, { updatedAt: T1 });
    const first = await sync.sync(project, null);
    // Issue 2 lands at the cursor's instant (updatedFrom is inclusive), issue 3 after it.
    fake.issue(2, { updatedAt: T1 });
    fake.issue(3, { updatedAt: T2 });
    fake.rev = "2";
    const next = await sync.sync(project, first.cursor);
    expect(fake.listCalls().at(-1)).toMatchObject({ updatedFrom: T1 });
    expect(next.issues.map((i) => i.key)).toEqual(["CDEN-2", "CDEN-3"]);
    expect(JSON.parse(next.cursor ?? "")).toMatchObject({ rev: "2", updatedAt: T2, ids: [3] });

    // The marker moves again with nothing new listed: no issues, the cursor keeps its place.
    fake.rev = "3";
    const quiet = await sync.sync(project, next.cursor);
    expect(quiet.issues).toEqual([]);
    expect(JSON.parse(quiet.cursor ?? "")).toMatchObject({ rev: "3", updatedAt: T2, ids: [3] });
  });

  it("pages to exhaustion by moving updatedFrom to the last update seen", async () => {
    const { fake, sync } = setup();
    const at = (i: number) => new Date(Date.parse(T1) + i * 1000).toISOString();
    for (let i = 1; i <= PAGE_SIZE + 2; i++) fake.issue(i, { updatedAt: at(i) });
    const result = await sync.sync(project, null);
    expect(result.issues).toHaveLength(PAGE_SIZE + 2);
    expect(new Set(result.issues.map((i) => i.number)).size).toBe(PAGE_SIZE + 2);
    expect(fake.listCalls().map((q) => q?.updatedFrom)).toEqual([undefined, at(PAGE_SIZE)]);
  });

  it("fails rather than loop when a full page shares one update time", async () => {
    const { fake, sync } = setup();
    for (let i = 1; i <= PAGE_SIZE + 1; i++) fake.issue(i, { updatedAt: T1 });
    await expect(sync.sync(project, null)).rejects.toThrow(/share the update time/);
  });

  it("closes an issue archived without an update and reopens it when restored (CDEN-99)", async () => {
    const { fake, sync } = setup();
    fake.issue(1, { updatedAt: T1 });
    fake.issue(2, { updatedAt: T1 });
    const first = await sync.sync(project, null);
    expect(first.issues.map((i) => i.state)).toEqual(["open", "open"]);

    // itsaplan archives without touching updatedAt; only the board marker moves.
    fake.issue(1, { updatedAt: T1, archivedAt: T2 });
    fake.rev = "2";
    const archived = await sync.sync(project, first.cursor);
    expect(archived.issues).toMatchObject([
      { key: "CDEN-1", state: "closed", closedAt: T2, stateReason: "not_planned" },
    ]);
    expect(JSON.parse(archived.cursor ?? "")).toMatchObject({ archived: [1] });

    // Nothing changed in the archive: nothing to report.
    fake.rev = "3";
    const quiet = await sync.sync(project, archived.cursor);
    expect(quiet.issues).toEqual([]);

    // Restored (again without an update): reported open. Issue 2, archived and then deleted,
    // is gone and reported as nothing.
    fake.issue(1, { updatedAt: T1, archivedAt: null });
    fake.issue(2, { updatedAt: T1, archivedAt: T2 });
    fake.rev = "4";
    const both = await sync.sync(project, quiet.cursor);
    expect(both.issues.map((i) => [i.key, i.state])).toEqual([
      ["CDEN-2", "closed"],
      ["CDEN-1", "open"],
    ]);
    fake.issues = fake.issues.filter((i) => i.id !== 2);
    fake.rev = "5";
    const gone = await sync.sync(project, both.cursor);
    expect(gone.issues).toEqual([]);
    expect(JSON.parse(gone.cursor ?? "")).toMatchObject({ archived: [] });
  });

  it("reports an issue archived between the listing and the archive read (CDEN-99)", async () => {
    const { fake, sync } = setup();
    fake.issue(1, { updatedAt: T1 });
    const first = await sync.sync(project, null);
    // Edited since the cursor, so listed open; archived before the sync reads the archive.
    fake.issue(1, { updatedAt: T2 });
    fake.beforeArchivedRead = () => fake.issue(1, { updatedAt: T2, archivedAt: T2 });
    fake.rev = "2";
    const raced = await sync.sync(project, first.cursor);
    // The issue is read whole after the archive read (CDEN-39), so it already shows archived;
    // the archive list still saw it open, so the next sync reports it again.
    expect(raced.issues.map((i) => [i.key, i.state])).toEqual([["CDEN-1", "closed"]]);
    fake.rev = "3";
    const next = await sync.sync(project, raced.cursor);
    expect(next.issues.map((i) => [i.key, i.state])).toEqual([["CDEN-1", "closed"]]);
  });

  it("reports an issue restored between the listing and the archive read (CDEN-99)", async () => {
    const { fake, sync } = setup();
    fake.issue(1, { updatedAt: T1, archivedAt: T1 });
    const first = await sync.sync(project, null);
    expect(first.issues.map((i) => i.state)).toEqual(["closed"]);
    // Edited since the cursor, so listed archived; restored before the sync reads the archive.
    fake.issue(1, { updatedAt: T2, archivedAt: T1 });
    fake.beforeArchivedRead = () => fake.issue(1, { updatedAt: T2, archivedAt: null });
    fake.rev = "2";
    const raced = await sync.sync(project, first.cursor);
    // Read whole after the archive read (CDEN-39): already restored.
    expect(raced.issues.map((i) => [i.key, i.state])).toEqual([["CDEN-1", "open"]]);
    fake.rev = "3";
    const next = await sync.sync(project, raced.cursor);
    expect(next.issues.map((i) => [i.key, i.state])).toEqual([["CDEN-1", "open"]]);
  });

  it("reports archived issues once on the first sync from a cursor older than CDEN-99", async () => {
    const { fake, sync } = setup();
    fake.issue(1, { updatedAt: T1 });
    fake.issue(2, { updatedAt: T1, archivedAt: T2 });
    // Written before CDEN-99: no archived list, so the archive is all news once.
    const old = JSON.stringify({ rev: "1", updatedAt: T1, ids: [1, 2], stateTypes: true });
    fake.rev = "2";
    const upgraded = await sync.sync(project, old);
    expect(upgraded.issues.map((i) => [i.key, i.state])).toEqual([["CDEN-2", "closed"]]);
    expect(JSON.parse(upgraded.cursor ?? "")).toMatchObject({ archived: [2] });
    fake.rev = "3";
    expect((await sync.sync(project, upgraded.cursor)).issues).toEqual([]);
  });

  it("lists every issue again, once, from a cursor older than CDEN-241", async () => {
    const { fake, sync } = setup();
    fake.issue(1, { updatedAt: T1, columnId: 46 }); // Backlog
    fake.issue(2, { updatedAt: T1, columnId: 47 }); // Todo
    // Written before stored issues carried a stateType; the board marker hasn't moved since.
    const old = JSON.stringify({ rev: "1", updatedAt: T1, ids: [1, 2], archived: [] });
    const upgraded = await sync.sync(project, old);
    expect(fake.listCalls()).toMatchObject([{ updatedFrom: undefined }]);
    expect(upgraded.issues.map((i) => [i.key, i.stateType])).toEqual([
      ["CDEN-1", "backlog"],
      ["CDEN-2", "unstarted"],
    ]);
    expect(JSON.parse(upgraded.cursor ?? "")).toMatchObject({ stateTypes: true });
    // Once is enough: the new cursor is incremental again.
    expect(await sync.sync(project, upgraded.cursor)).toMatchObject({ issues: [], changed: false });
  });

  it("imports archived issues as closed on the first sync, once", async () => {
    const { fake, sync } = setup();
    fake.issue(1, { updatedAt: T1, archivedAt: T2 });
    const first = await sync.sync(project, null);
    expect(first.issues).toMatchObject([{ key: "CDEN-1", state: "closed" }]);
    fake.rev = "2";
    expect((await sync.sync(project, first.cursor)).issues).toEqual([]);
  });

  it("reads the project again when an issue points at a label it doesn't know", async () => {
    const { fake, sync } = setup();
    fake.issue(1, { updatedAt: T1 });
    await sync.sync(project, null);
    fake.project.labels.push({ id: 99, name: "fresh" } as ItsaplanProject["labels"][number]);
    fake.issue(1, { updatedAt: T2, labelIds: [99] });
    fake.rev = "2";
    const first = JSON.stringify({ rev: "1", updatedAt: T1, ids: [1] });
    const next = await sync.sync(project, first);
    expect(next.issues[0]?.labels).toEqual(["fresh"]);
    expect(fake.calls.filter((c) => c.path === "/projects/CDEN")).toHaveLength(2);
  });

  it("runs at most ISSUE_READ_CONCURRENCY per-issue reads at once on a big import", async () => {
    const fake = new FakeItsaplan();
    let active = 0;
    let peak = 0;
    const get = async <T>(path: string, query?: Query): Promise<T> => {
      if (!path.startsWith("/issues/")) return fake.get<T>(path, query);
      active++;
      peak = Math.max(peak, active);
      try {
        // Yield so every read the sync has started is in flight together.
        await new Promise((resolve) => setImmediate(resolve));
        return await fake.get<T>(path, query);
      } finally {
        active--;
      }
    };
    const sync = new ItsaplanSync({ client: { get }, webBaseUrl: "https://plan.example.com" });
    for (let i = 1; i <= 20; i++) fake.issue(i, { updatedAt: T1 });
    const result = await sync.sync(project, null);
    expect(result.issues).toHaveLength(20);
    expect(peak).toBe(ISSUE_READ_CONCURRENCY);
    expect(ISSUE_READ_CONCURRENCY).toBe(4);
  });

  it("goes on from where a 429 stopped a full listing, reading nothing twice (CDEN-262)", async () => {
    const { fake, sync } = setup();
    const at = (i: number) => new Date(Date.parse(T1) + i * 1000).toISOString();
    const total = PAGE_SIZE + 2;
    for (let i = 1; i <= total; i++) fake.issue(i, { updatedAt: at(i) });

    // The project, the board marker, the board and the first page, then the limit: the second
    // page is refused.
    fake.quota = 4;
    await expect(sync.sync(project, null)).rejects.toBeInstanceOf(ItsaplanRateLimitError);
    expect(fake.listCalls().map((q) => q?.updatedFrom)).toEqual([undefined]);

    // The next window: the listing goes on from the first page's end, not from page one, and the
    // limit stops it again among the per-issue reads. Reads queued behind the 429 are not sent.
    fake.calls.length = 0;
    fake.limited.length = 0;
    fake.quota = 600;
    await expect(sync.sync(project, null)).rejects.toBeInstanceOf(ItsaplanRateLimitError);
    expect(fake.listCalls().map((q) => q?.updatedFrom)).toEqual([at(PAGE_SIZE)]);
    expect(fake.limited.length).toBeLessThanOrEqual(ISSUE_READ_CONCURRENCY);
    const reads = fake.calls.filter((c) => c.path.startsWith("/issues/")).map((c) => c.path);

    // The window after: it completes, without reading again what the last attempt read.
    fake.calls.length = 0;
    fake.quota = Number.POSITIVE_INFINITY;
    const result = await sync.sync(project, null);
    expect(result.issues).toHaveLength(total);
    expect(new Set(result.issues.map((i) => i.number)).size).toBe(total);
    expect(JSON.parse(result.cursor ?? "")).toMatchObject({
      updatedAt: at(total),
      stateTypes: true,
    });
    const rest = fake.calls.filter((c) => c.path.startsWith("/issues/")).map((c) => c.path);
    expect(rest.filter((path) => reads.includes(path))).toEqual([]);
    // Every issue read whole, counted and its creator read exactly once over the three attempts.
    expect(reads.length + rest.length).toBe(3 * total);

    // Done: the next sync without a cursor is a new full listing from page one.
    fake.calls.length = 0;
    await sync.sync(project, null);
    expect(fake.listCalls().map((q) => q?.updatedFrom)).toEqual([undefined, at(PAGE_SIZE)]);
  });

  it("saves the first attempt's board marker, so a change between attempts shows (CDEN-269)", async () => {
    const { fake, sync } = setup();
    fake.issue(1, { updatedAt: T1 });
    // The project, the marker, the page, the archive, the issue marker and the whole read: the
    // comment count is refused.
    fake.quota = 6;
    await expect(sync.sync(project, null)).rejects.toBeInstanceOf(ItsaplanRateLimitError);
    expect(fake.calls.map((c) => c.path)).toContain("/issues/1");

    // Archived between the attempts, without an update: only the board marker moves.
    fake.issue(1, { updatedAt: T1, archivedAt: T2 });
    fake.rev = "2";
    fake.quota = Number.POSITIVE_INFINITY;
    const done = await sync.sync(project, null);
    // The listing reuses attempt one's read, so it imports the issue as it was then...
    expect(done.issues.map((i) => [i.key, i.state])).toEqual([["CDEN-1", "open"]]);
    expect(JSON.parse(done.cursor ?? "")).toMatchObject({ rev: "1" });
    // ...and the marker it saved is older than the archive, so the next sync sees it.
    const next = await sync.sync(project, done.cursor);
    expect(next.changed).toBe(true);
    expect(next.issues.map((i) => [i.key, i.state])).toEqual([["CDEN-1", "closed"]]);
  });

  it("forgets a project key's kept listing, ids and creators (CDEN-270)", async () => {
    const { fake, sync } = setup();
    fake.issue(1, { updatedAt: T1 });
    // As in CDEN-269: the comment count is refused, so the listing is kept with issue 1 read.
    fake.quota = 6;
    await expect(sync.sync(project, null)).rejects.toBeInstanceOf(ItsaplanRateLimitError);
    expect(sync.keys()).toEqual(["CDEN"]);

    sync.forget("CDEN");
    expect(sync.keys()).toEqual([]);
    // Nothing is resumed: the project and the issue are read again, from page one.
    fake.calls.length = 0;
    fake.quota = Number.POSITIVE_INFINITY;
    const done = await sync.sync(project, null);
    expect(done.issues.map((i) => i.key)).toEqual(["CDEN-1"]);
    expect(fake.calls.map((c) => c.path)).toEqual(
      expect.arrayContaining(["/projects/CDEN", "/issues/1", "/issues/1/feed"]),
    );
    expect(sync.keys()).toEqual(["CDEN"]);

    // The creator read is cached until the key is forgotten.
    sync.forget("CDEN");
    fake.calls.length = 0;
    await sync.sync(project, null);
    expect(fake.calls.filter((c) => c.path === "/issues/1/feed")).toHaveLength(1);
  });

  it.each([
    ["not JSON", "{oops"],
    ["an unknown shape", JSON.stringify({ version: 2, position: "abc" })],
    ["wrong types", JSON.stringify({ rev: 1, updatedAt: T1, ids: [1] })],
    ["a bad archived list", JSON.stringify({ rev: "1", updatedAt: T1, ids: [], archived: ["x"] })],
  ])("falls back to a full sync with one warning when the cursor is %s", async (_, cursor) => {
    const fake = new FakeItsaplan();
    const warnings: string[] = [];
    const sync = new ItsaplanSync({
      client: fake,
      webBaseUrl: "https://plan.example.com",
      warn: (message) => warnings.push(message),
    });
    fake.issue(1, { updatedAt: T1 });
    const result = await sync.sync(project, cursor);
    expect(result.issues.map((i) => i.key)).toEqual(["CDEN-1"]);
    expect(fake.listCalls()).toMatchObject([{ updatedFrom: undefined }]);
    expect(JSON.parse(result.cursor ?? "")).toEqual({
      rev: "1",
      updatedAt: T1,
      ids: [1],
      archived: [],
      issueRevs: { "1": "0" },
      issueRevsFrom: "board",
      closedRevs: {},
      numbers: { "1": 1 },
      reconciledAt: expect.any(String),
      stateTypes: true,
    });
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/CDEN sync cursor is unreadable/);
  });
});

describe("ItsaplanSync: a tick's cost doesn't grow with the backlog (CDEN-160)", () => {
  const OPEN = 120;
  const linkTo = (id: number) => ({
    kind: "blocks",
    direction: "outward" as const,
    issue: { id, sequenceNumber: id, identifier: `CDEN-${id}` },
  });

  async function backlog() {
    const { fake, sync } = setup();
    for (let id = 1; id <= OPEN; id++) fake.issue(id, { updatedAt: T1 });
    const first = await sync.sync(project, null);
    fake.calls.length = 0;
    return { fake, sync, cursor: first.cursor };
  }

  /** What the single read adds to a list row (an issue read whole). */
  const detail = { updatedAt: T1, links: [], subtasks: [] };
  const revCalls = (fake: FakeItsaplan) => fake.calls.filter((c) => c.path === "/sync/rev");

  it("reads a fixed number of times for one edited issue among many open ones", async () => {
    const { fake, sync, cursor } = await backlog();
    fake.issue(7, { updatedAt: T2, title: "Edited" });
    fake.rev = "2";
    const result = await sync.sync(project, cursor);
    expect(result.issues.map((i) => [i.key, i.title])).toEqual([["CDEN-7", "Edited"]]);
    // The board marker, the board, the listing, the archive, the issue and its comment count.
    expect(revCalls(fake)).toHaveLength(1);
    expect(fake.calls).toHaveLength(6);
  });

  it("finds a link or checklist change on one of many open issues in one board read", async () => {
    const { fake, sync, cursor } = await backlog();
    fake.issue(7, { updatedAt: T1, links: [linkTo(8)] });
    fake.issue(9, {
      ...detail,
      checklists: [{ id: 1, items: [{ id: 1, content: "a", done: false }] }],
    });
    fake.rev = "2";
    const result = await sync.sync(project, cursor);
    expect(result.issues.map((i) => i.key).sort()).toEqual(["CDEN-7", "CDEN-9"]);
    expect(result.issues.find((i) => i.key === "CDEN-9")?.checklist).toEqual({ done: 0, total: 1 });
    expect(revCalls(fake)).toHaveLength(1);
    expect(fake.calls.filter((c) => c.path === "/projects/CDEN/issues/board")).toHaveLength(1);
    expect(fake.calls.length).toBeLessThanOrEqual(4 + 2 * 2);

    // Ticked: the item moves, nothing else does.
    fake.issue(9, {
      ...detail,
      checklists: [{ id: 1, items: [{ id: 1, content: "a", done: true }] }],
    });
    fake.rev = "3";
    fake.calls.length = 0;
    const ticked = await sync.sync(project, result.cursor);
    expect(ticked.issues.map((i) => [i.key, i.checklist])).toEqual([
      ["CDEN-9", { done: 1, total: 1 }],
    ]);
  });

  it("still syncs against an itsaplan whose board rows have no links or checklists", async () => {
    const { fake, sync, cursor } = await backlog();
    fake.oldBoard = true;
    fake.issue(7, { updatedAt: T2, title: "Edited" });
    fake.rev = "2";
    const result = await sync.sync(project, cursor);
    expect(result.issues.map((i) => [i.key, i.title])).toEqual([["CDEN-7", "Edited"]]);
    expect(revCalls(fake)).toHaveLength(1);
  });

  it("fails the sync with a 502 when the board answer can't be read", async () => {
    const { fake, sync, cursor } = await backlog();
    fake.issue(7, { updatedAt: T2, id: "7" as never });
    fake.rev = "2";
    await expect(sync.sync(project, cursor)).rejects.toMatchObject({
      status: 502,
      message: "itsaplan's board answer was not understood",
    });
  });

  it("loads a cursor written with issue markers: compared once, no re-emit, then the board", async () => {
    const { fake, sync, cursor } = await backlog();
    // As the code before CDEN-160 wrote it: `issueRevs` holds each open issue's marker.
    const { issueRevsFrom: _, ...older } = JSON.parse(cursor ?? "");
    older.issueRevs = Object.fromEntries(Object.keys(older.issueRevs).map((id) => [id, "4"]));
    for (let id = 1; id <= OPEN; id++) fake.issueRevs.set(id, "4");
    // Issue 7 got a link since: its marker moved, its `updatedAt` didn't.
    fake.issue(7, { updatedAt: T1, links: [linkTo(8)] });
    fake.issueRevs.set(7, "5");
    fake.rev = "2";
    const upgraded = await sync.sync(project, JSON.stringify(older));
    expect(upgraded.issues.map((i) => i.key)).toEqual(["CDEN-7"]);
    expect(revCalls(fake)).toHaveLength(1 + Math.ceil(OPEN / 20));
    const next = JSON.parse(upgraded.cursor ?? "");
    expect(next.issueRevsFrom).toBe("board");
    expect(Object.keys(next.issueRevs)).toHaveLength(OPEN);

    // From then on the board alone: nothing changed, nothing re-emitted, one marker read.
    fake.rev = "3";
    fake.calls.length = 0;
    const after = await sync.sync(project, upgraded.cursor);
    expect(after.issues).toEqual([]);
    expect(revCalls(fake)).toHaveLength(1);
  });
});

describe("ItsaplanSync.newComments", () => {
  it("returns the comments after the known count, replies included, oldest first", async () => {
    const { fake, sync } = setup();
    fake.issue(1, { updatedAt: T1 });
    const c = (id: number, minute: number, replyToId: number | null = null) => ({
      id,
      replyToId,
      createdAt: `2026-12-01T10:0${minute}:00.000Z`,
      actorUserId: QWENNY,
    });
    // Pages: [10, 11, reply 13] then [12].
    fake.comments.set(1, [c(10, 1), c(11, 2), c(12, 4), c(13, 3, 10)]);
    const listed = await sync.newComments(project, { number: 1, key: "CDEN-1" }, 2);
    expect(listed).toEqual([
      {
        id: 13,
        author: "qwenny",
        body: "comment 13",
        createdAt: "2026-12-01T10:03:00.000Z",
        url: "https://plan.example.com/team/issue/CDEN-1#comment-13",
        // qwenny is the project's mapped agent: CodeDen's own comment (CDEN-32).
        fromCodeden: true,
        byCodedenAccount: true,
      },
      expect.objectContaining({ id: 12 }),
    ]);
    // The issue id came from its number, as no sync had listed it.
    expect(fake.calls.some((call) => call.path === "/projects/CDEN/issues/1")).toBe(true);
  });

  it("knows CodeDen's account and members by user id, never by a display name (CDEN-124)", async () => {
    const { fake, sync } = setup();
    fake.issue(1, { updatedAt: T1 });
    const at = "2026-12-01T10:01:00.000Z";
    const marker = "<!-- codeden -->";
    fake.comments.set(1, [
      { id: 1, replyToId: null, createdAt: at, actorUserId: QWENNY, actorName: "Qwenny" },
      // A non-member whose display name is the agent's username, even with CodeDen's marker.
      { id: 2, replyToId: null, createdAt: at, actorUserId: "u-x", actorName: "qwenny" },
      {
        id: 3,
        replyToId: null,
        createdAt: at,
        actorUserId: "u-x",
        actorName: "qwenny",
        body: `hi ${marker}`,
      },
      // Another member.
      { id: 4, replyToId: null, createdAt: at, actorUserId: GARY, actorName: "Gary GitHub" },
    ]);
    const listed = await sync.newComments(project, { number: 1, key: "CDEN-1" }, 0);
    expect(
      listed.map(({ id, author, fromCodeden, byCodedenAccount }) => ({
        id,
        author,
        fromCodeden,
        byCodedenAccount,
      })),
    ).toEqual([
      { id: 1, author: "qwenny", fromCodeden: true, byCodedenAccount: true },
      { id: 2, author: null, fromCodeden: false, byCodedenAccount: false },
      // The marker still keeps automations off it, but it isn't the work of CodeDen's account.
      { id: 3, author: null, fromCodeden: true, byCodedenAccount: false },
      { id: 4, author: "gary", fromCodeden: false, byCodedenAccount: false },
    ]);
  });

  it("orders comments that arrive out of order by time, then id", async () => {
    const { fake, sync } = setup();
    fake.issue(1, { updatedAt: T1 });
    const c = (id: number, minute: number) => ({
      id,
      replyToId: null,
      createdAt: `2026-12-01T10:0${minute}:00.000Z`,
      actorUserId: QWENNY,
    });
    // itsaplan returns them as stored: pages [21, 23] then [22, 20]; 22 and 23 share a time.
    fake.comments.set(1, [c(21, 5), c(23, 3), c(22, 3), c(20, 1)]);
    const listed = await sync.newComments(project, { number: 1, key: "CDEN-1" }, 0);
    expect(listed.map((comment) => comment.id)).toEqual([20, 22, 23, 21]);
  });
});

describe("ItsaplanSync: deleted issues (CDEN-105)", () => {
  const START = Date.parse("2026-12-04T09:00:00.000Z");

  /** A sync over the fake with a clock and a projection the results are applied to. */
  function setupStored() {
    const fake = new FakeItsaplan();
    const clock = { now: START };
    const stored = new Map<number, TrackerIssue>();
    const fresh = () =>
      new ItsaplanSync({
        client: fake,
        webBaseUrl: "https://plan.example.com",
        storedIssue: (projectId, number) =>
          projectId === project.id ? stored.get(number) : undefined,
        storedIssueById: (projectId, externalId) =>
          projectId === project.id
            ? [...stored.values()].find((i) => i.externalId === externalId)
            : undefined,
        openIssues: (projectId) =>
          projectId === project.id ? [...stored.values()].filter((i) => i.state === "open") : [],
        now: () => clock.now,
      });
    let sync = fresh();
    let cursor: string | null = null;
    const run = async () => {
      const result = await sync.sync(project, cursor);
      for (const issue of result.issues) stored.set(issue.number, issue);
      cursor = result.cursor;
      return result;
    };
    /** A server restart after an upgrade: a new process, its cursor written before CDEN-105. */
    const restart = () => {
      const { numbers: _, ...older } = JSON.parse(cursor ?? "");
      cursor = JSON.stringify(older);
      sync = fresh();
    };
    /** The cursor stops watching the issue (deleted before CDEN-105 dropped it unreported). */
    const unwatch = (id: number) => {
      const next = JSON.parse(cursor ?? "");
      delete next.issueRevs[id];
      delete next.numbers[id];
      cursor = JSON.stringify(next);
    };
    /** No usable cursor: the next sync lists the project again (the CDEN-241 one-time re-list). */
    const relist = () => {
      cursor = null;
    };
    return { fake, clock, stored, run, restart, unwatch, relist };
  }

  it("reports a deleted issue closed at the next sync when its marker moved", async () => {
    const { fake, clock, stored, run } = setupStored();
    fake.issue(1, { updatedAt: T1, title: "Keep me" });
    fake.issue(2, { updatedAt: T1 });
    await run();
    expect(stored.get(2)?.state).toBe("open");

    fake.issues = fake.issues.filter((i) => i.id !== 2);
    fake.issueRevs.set(2, "9");
    fake.rev = "2";
    clock.now += 60_000;
    const gone = await run();
    expect(gone.issues).toMatchObject([
      {
        key: "CDEN-2",
        state: "closed",
        stateReason: "not_planned",
        closedAt: "2026-12-04T09:01:00.000Z",
      },
    ]);
    expect(stored.get(1)).toMatchObject({ state: "open", title: "Keep me" });
    const next = JSON.parse(gone.cursor ?? "");
    expect(next.issueRevs).toEqual({ "1": "0" });
    expect(next.numbers).toEqual({ "1": 1 });
  });

  it("reports a deletion after a restart from a cursor without numbers (CDEN-279)", async () => {
    const { fake, clock, stored, run, restart } = setupStored();
    fake.issue(1, { updatedAt: T1 });
    fake.issue(2, { updatedAt: T1 });
    await run();
    restart();

    fake.issues = fake.issues.filter((i) => i.id !== 2);
    fake.issueRevs.set(2, "9");
    fake.rev = "2";
    clock.now += 60_000;
    const gone = await run();
    expect(gone.issues).toMatchObject([
      { key: "CDEN-2", state: "closed", stateReason: "not_planned" },
    ]);
    expect(stored.get(2)?.state).toBe("closed");
    expect(stored.get(1)?.state).toBe("open");
    expect(JSON.parse(gone.cursor ?? "").issueRevs).toEqual({ "1": "0" });
  });

  it("finds a deletion that moved no issue marker by an occasional full listing", async () => {
    const { fake, clock, stored, run } = setupStored();
    fake.issue(1, { updatedAt: T1 });
    fake.issue(2, { updatedAt: T1 });
    await run();

    // Within the interval a board change costs no full listing, so the deletion waits.
    fake.boardGhosts = fake.issues.filter((i) => i.id === 2);
    fake.issues = fake.issues.filter((i) => i.id !== 2);
    fake.rev = "2";
    clock.now += RECONCILE_INTERVAL_MS - 1;
    fake.calls.length = 0;
    const early = await run();
    expect(early.issues).toEqual([]);
    expect(fake.listCalls()).toHaveLength(1);
    expect(stored.get(2)?.state).toBe("open");

    fake.rev = "3";
    clock.now += 1;
    fake.calls.length = 0;
    const late = await run();
    expect(late.issues.map((i) => [i.key, i.state])).toEqual([["CDEN-2", "closed"]]);
    expect(fake.listCalls().map((q) => q?.updatedFrom)).toEqual([T1, undefined]);
    expect(fake.calls.filter((c) => c.path === "/issues/2")).toHaveLength(1);
    expect(stored.get(2)?.state).toBe("closed");
    expect(JSON.parse(late.cursor ?? "")).toMatchObject({
      issueRevs: { "1": "0" },
      reconciledAt: new Date(clock.now).toISOString(),
    });

    // Reported once: the next check finds nothing.
    fake.rev = "4";
    clock.now += RECONCILE_INTERVAL_MS;
    expect((await run()).issues).toEqual([]);
  });

  it("keeps a watched open issue the full listing leaves out while its read still finds it (CDEN-281)", async () => {
    const { fake, clock, stored, run } = setupStored();
    fake.issue(1, { updatedAt: T1 });
    fake.issue(2, { updatedAt: T1 });
    await run();
    const before = stored.get(2);

    // Moved to another project or a listing lag: no 404, so it is no deletion.
    fake.unlisted.add(2);
    fake.rev = "2";
    clock.now += RECONCILE_INTERVAL_MS;
    fake.calls.length = 0;
    const result = await run();
    expect(fake.listCalls().map((q) => q?.updatedFrom)).toContain(undefined);
    expect(fake.calls.filter((c) => c.path === "/issues/2")).toHaveLength(1);
    expect(result.issues).toEqual([]);
    expect(stored.get(2)?.state).toBe("open");
    expect(stored.get(2)).toEqual(before);
    expect(JSON.parse(result.cursor ?? "").issueRevs).toEqual({ "1": "0", "2": "0" });
  });

  it.each([
    ["a 5xx", new ServiceError(502, "itsaplan_error", "itsaplan answered 502")],
    [
      "a timeout",
      new ServiceError(502, "itsaplan_unreachable", "itsaplan did not answer within 30 s"),
    ],
    ["a 429", new ItsaplanRateLimitError(Date.parse(T2))],
  ])("keeps the issue when its read answers %s", async (_, error) => {
    const { fake, clock, stored, run } = setupStored();
    fake.issue(1, { updatedAt: T1 });
    await run();
    const before = stored.get(1);

    // Gone from the listing and its marker moved, but the read isn't a definite 404.
    fake.issues = [];
    fake.issueRevs.set(1, "9");
    fake.readErrors.set(1, error);
    fake.rev = "2";
    clock.now += RECONCILE_INTERVAL_MS;
    await expect(run()).rejects.toBe(error);
    expect(stored.get(1)).toEqual(before);

    // Through the full listing alone (the marker didn't move) it is kept as well.
    fake.issueRevs.delete(1);
    await expect(run()).rejects.toBe(error);
    expect(stored.get(1)).toEqual(before);

    // Once the read answers 404 it is reported closed.
    fake.readErrors.delete(1);
    const gone = await run();
    expect(gone.issues.map((i) => [i.key, i.state])).toEqual([["CDEN-1", "closed"]]);
  });

  it("closes a deleted open issue the cursor no longer watches (CDEN-280)", async () => {
    const { fake, clock, stored, run, unwatch } = setupStored();
    fake.issue(1, { updatedAt: T1 });
    fake.issue(2, { updatedAt: T1 });
    await run();
    unwatch(2);

    fake.issues = fake.issues.filter((i) => i.id !== 2);
    fake.rev = "2";
    clock.now += RECONCILE_INTERVAL_MS;
    fake.calls.length = 0;
    const gone = await run();
    expect(gone.issues).toMatchObject([
      { key: "CDEN-2", state: "closed", stateReason: "not_planned" },
    ]);
    expect(fake.calls.filter((c) => c.path === "/issues/2")).toHaveLength(1);
    expect(stored.get(1)?.state).toBe("open");
    expect(JSON.parse(gone.cursor ?? "").issueRevs).toEqual({ "1": "0" });

    // Reported once.
    fake.rev = "3";
    clock.now += RECONCILE_INTERVAL_MS;
    expect((await run()).issues).toEqual([]);
  });

  it("closes a deleted open issue when the project is listed again (CDEN-280)", async () => {
    const { fake, clock, stored, run, relist } = setupStored();
    fake.issue(1, { updatedAt: T1 });
    fake.issue(2, { updatedAt: T1 });
    await run();
    relist();

    fake.issues = fake.issues.filter((i) => i.id !== 2);
    fake.rev = "2";
    clock.now += 60_000;
    const listed = await run();
    expect(listed.issues.map((i) => [i.key, i.state])).toEqual([
      ["CDEN-1", "open"],
      ["CDEN-2", "closed"],
    ]);
    expect(stored.get(2)).toMatchObject({ state: "closed", stateReason: "not_planned" });

    // Reported once: the next due check finds nothing.
    fake.rev = "3";
    clock.now += RECONCILE_INTERVAL_MS;
    expect((await run()).issues).toEqual([]);
  });

  it("keeps an unwatched open issue that still exists or whose read fails (CDEN-280)", async () => {
    const { fake, clock, stored, run, unwatch } = setupStored();
    fake.issue(1, { updatedAt: T1 });
    fake.issue(2, { updatedAt: T1 });
    await run();
    unwatch(2);
    const before = stored.get(2);

    // Left out of the listing, but its own read still finds it.
    fake.unlisted.add(2);
    fake.rev = "2";
    clock.now += RECONCILE_INTERVAL_MS;
    expect((await run()).issues).toEqual([]);
    expect(stored.get(2)).toEqual(before);

    // A transient error is no 404: the sync fails and nothing is closed.
    const error = new ServiceError(502, "itsaplan_error", "itsaplan answered 502");
    fake.readErrors.set(2, error);
    fake.rev = "3";
    clock.now += RECONCILE_INTERVAL_MS;
    await expect(run()).rejects.toBe(error);
    expect(stored.get(2)).toEqual(before);
  });

  it("keeps the CDEN-99 behaviour for an issue archived and then deleted", async () => {
    const { fake, clock, stored, run } = setupStored();
    fake.issue(1, { updatedAt: T1 });
    await run();
    fake.issue(1, { updatedAt: T1, archivedAt: T2 });
    fake.rev = "2";
    const archived = await run();
    expect(archived.issues).toMatchObject([{ key: "CDEN-1", state: "closed", closedAt: T2 }]);

    fake.issues = [];
    fake.issueRevs.set(1, "9");
    fake.rev = "3";
    clock.now += RECONCILE_INTERVAL_MS;
    const gone = await run();
    expect(gone.issues).toEqual([]);
    expect(JSON.parse(gone.cursor ?? "")).toMatchObject({ archived: [], issueRevs: {} });
    expect(stored.get(1)).toMatchObject({ state: "closed", closedAt: T2 });
  });
});
