import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Project, type TrackerIssue } from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { rowToProject } from "../src/db/rows";
import { projects, trackerLinks } from "../src/db/schema";
import { EventStore } from "../src/events/store";
import { GithubStore } from "../src/services/github/store";
import { MemorySecretStore } from "../src/services/secrets";
import { GITHUB_CAPABILITIES } from "../src/services/trackers/github/tracker";
import { ITSAPLAN_CAPABILITIES, ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { TrackerSync } from "../src/services/trackers/sync";
import { dayKey } from "../src/services/usage/aggregate";
import {
  FAKE_ITSAPLAN_URL,
  FakeItsaplan,
  itsaplanProject,
  itsaplanTracker,
} from "./fakes/itsaplan";
import { removeTree } from "./support/remove-tree";

/**
 * CDEN-39: the itsaplan adapter fills the lifecycle fields (FR-L1, FR-L4), sees link and
 * checklist changes that leave `updatedAt` alone, and the projection keeps `tracker_links`,
 * the partners' `blockedBy`, the parents' child counts and `tracker_phases`.
 */

/** Cycle dates start in `timeZone`: UTC unless a test names one, so no expectation depends on the host. */
function adapter(fake: FakeItsaplan, timeZone = "UTC"): ItsaplanTracker {
  const secrets = new MemorySecretStore();
  void secrets.set("itsaplan.token", fake.key);
  return new ItsaplanTracker({
    secrets,
    savedBaseUrl: () => FAKE_ITSAPLAN_URL,
    fetch: fake.fetch,
    timeZone: () => timeZone,
  });
}

const byKey = (issues: TrackerIssue[], key: string) => {
  const issue = issues.find((i) => i.key === key);
  if (!issue) throw new Error(`no ${key} in ${issues.map((i) => i.key).join(", ")}`);
  return issue;
};

describe("itsaplan lifecycle sync (CDEN-39)", () => {
  it("fills hierarchy, links, checklist, phase, initiative, priority and people", async () => {
    const fake = new FakeItsaplan();
    const tracker = adapter(fake);
    const project = itsaplanProject(fake);
    const cycle = fake.addCycle("Cycle 1", "2026-12-01", "2026-12-14");
    const patrick = fake.user("patrick");
    const gary = fake.user("gary", "agent");
    const epic = fake.addIssue({ title: "Epic" });
    const child = fake.addIssue({ title: "Child" });
    const done = fake.addIssue({ title: "Done child", columnId: fake.column("completed") });
    const blocker = fake.addIssue({ title: "Blocker" });
    for (const id of [child.id, done.id]) fake.touch(id, (i) => (i.parentId = epic.id));
    fake.touch(child.id, (i) => {
      i.cycleId = cycle;
      i.priority = "high";
      i.assigneeUserId = patrick.userId;
      i.delegateUserId = gary.userId;
      i.initiative = { id: 2, title: "Pluggable trackers" };
    });
    fake.linkIssues(blocker.id, child.id, "blocks");
    const list = fake.addChecklist(child.id, ["works", "tested"]);
    fake.setItem(list.items[0]?.id ?? 0, true);

    const { issues } = await tracker.sync(project, null);
    const key = (n: number) => `${fake.projectKey}-${n}`;
    expect(byKey(issues, key(epic.sequenceNumber))).toMatchObject({
      parentKey: null,
      childCount: 2,
      openChildCount: 1,
      blockedBy: [],
      checklist: null,
      phase: null,
    });
    expect(byKey(issues, key(child.sequenceNumber))).toMatchObject({
      parentKey: key(epic.sequenceNumber),
      childCount: 0,
      blockedBy: [key(blocker.sequenceNumber)],
      issueLinks: [
        { from: key(blocker.sequenceNumber), to: key(child.sequenceNumber), kind: "blocks" },
      ],
      checklist: { done: 1, total: 2 },
      phase: {
        id: String(cycle),
        name: "Cycle 1",
        startsAt: "2026-12-01T00:00:00.000Z",
        endsAt: "2026-12-14T00:00:00.000Z",
      },
      initiative: "Pluggable trackers",
      initiativeId: "2",
      priority: "high",
      assignee: "patrick",
      delegate: "gary",
    });

    const detail = await tracker.getIssue(project, {
      number: child.sequenceNumber,
      key: key(child.sequenceNumber),
    });
    expect(detail.checklistItems?.map((i) => [i.text, i.done])).toEqual([
      ["works", true],
      ["tested", false],
    ]);
    expect(detail.links).toEqual([{ kind: "blocked_by", key: key(blocker.sequenceNumber) }]);
    const parent = await tracker.getIssue(project, {
      number: epic.sequenceNumber,
      key: key(epic.sequenceNumber),
    });
    expect(parent.children?.map((c) => c.key)).toEqual([
      key(child.sequenceNumber),
      key(done.sequenceNumber),
    ]);
  });

  it("reads only the issues whose link or checklist changed, and one sync/rev when idle", async () => {
    const fake = new FakeItsaplan();
    const tracker = adapter(fake);
    const project = itsaplanProject(fake);
    const a = fake.addIssue({ title: "A" });
    const b = fake.addIssue({ title: "B" });
    const c = fake.addIssue({ title: "C" });
    const first = await tracker.sync(project, null);

    fake.requests.length = 0;
    const idle = await tracker.sync(project, first.cursor);
    expect(idle.changed).toBe(false);
    expect(fake.requests).toEqual([`GET /sync/rev?scopes=board%3A${fake.project.project.id}`]);

    // A links to B and C gets a checklist: neither moves an `updatedAt`.
    fake.linkIssues(a.id, b.id, "blocks");
    fake.addChecklist(c.id, ["one"]);
    fake.requests.length = 0;
    const next = await tracker.sync(project, idle.cursor);
    const details = fake.requests.filter((r) => /^GET \/issues\/\d+$/.test(r));
    expect(details.sort()).toEqual([`GET /issues/${a.id}`, `GET /issues/${c.id}`].sort());
    expect(next.issues.map((i) => i.number).sort()).toEqual([a.sequenceNumber, c.sequenceNumber]);
    expect(byKey(next.issues, `${fake.projectKey}-${c.sequenceNumber}`).checklist).toEqual({
      done: 0,
      total: 1,
    });
  });

  it("closes a canceled issue that duplicates another as a duplicate", async () => {
    const fake = new FakeItsaplan();
    const tracker = adapter(fake);
    const project = itsaplanProject(fake);
    const original = fake.addIssue({ title: "Original" });
    const dupe = fake.addIssue({ title: "Dupe" });
    const dropped = fake.addIssue({ title: "Dropped" });
    fake.linkIssues(dupe.id, original.id, "duplicates");
    for (const id of [dupe.id, dropped.id]) {
      fake.touch(id, (i) => (i.columnId = fake.column("canceled")));
    }
    const { issues } = await tracker.sync(project, null);
    const reason = (n: number) => byKey(issues, `${fake.projectKey}-${n}`).stateReason;
    expect(reason(dupe.sequenceNumber)).toBe("duplicate");
    expect(reason(dropped.sequenceNumber)).toBe("not_planned");
    // The original is open: linked, but no reason.
    expect(reason(original.sequenceNumber)).toBeNull();
  });

  it("sees a link or checklist change on an issue closed before it (CDEN-157)", async () => {
    const fake = new FakeItsaplan();
    const tracker = adapter(fake);
    const project = itsaplanProject(fake);
    const original = fake.addIssue({ title: "Original" });
    const dupe = fake.addIssue({ title: "Dupe" });
    const done = fake.addIssue({ title: "Done", columnId: fake.column("completed") });
    const quiet = fake.addIssue({ title: "Quiet", columnId: fake.column("completed") });
    fake.touch(dupe.id, (i) => (i.columnId = fake.column("canceled")));
    const first = await tracker.sync(project, null);
    const key = (n: number) => `${fake.projectKey}-${n}`;
    expect(byKey(first.issues, key(dupe.sequenceNumber)).stateReason).toBe("not_planned");

    // Linked and given a checklist after closing: neither moves an `updatedAt`.
    fake.linkIssues(dupe.id, original.id, "duplicates");
    fake.addChecklist(done.id, ["one"]);
    fake.requests.length = 0;
    const next = await tracker.sync(project, first.cursor);
    const details = fake.requests.filter((r) => /^GET \/issues\/\d+$/.test(r));
    expect(details.sort()).toEqual([`GET /issues/${dupe.id}`, `GET /issues/${done.id}`].sort());
    expect(byKey(next.issues, key(dupe.sequenceNumber)).stateReason).toBe("duplicate");
    expect(byKey(next.issues, key(done.sequenceNumber)).checklist).toEqual({ done: 0, total: 1 });
    expect(next.issues.some((i) => i.number === quiet.sequenceNumber)).toBe(false);

    // Seen once: the next board change reads neither again.
    fake.addChecklist(original.id, ["two"]);
    fake.requests.length = 0;
    await tracker.sync(project, next.cursor);
    const again = fake.requests.filter((r) => /^GET \/issues\/\d+$/.test(r));
    expect(again).toEqual([`GET /issues/${original.id}`]);
  });

  it("ends a cycle finished early when it was finished, not on its planned end date (CDEN-301)", async () => {
    const fake = new FakeItsaplan();
    const tracker = adapter(fake);
    const early = fake.addCycle("Early", "2026-12-01", "2026-12-14");
    const open = fake.addCycle("Open", "2026-12-15", "2026-12-28");
    const late = fake.addCycle("Late", "2026-11-01", "2026-11-14");
    for (const [id, completedAt] of [
      [early, "2026-12-05T10:30:00.000Z"],
      [late, "2026-11-20T09:00:00.000Z"],
    ] as const) {
      const cycle = fake.cycles.find((c) => c.id === id);
      if (cycle) cycle.completedAt = completedAt;
    }

    const phases = await tracker.listPhases(itsaplanProject(fake));
    const endsAt = (id: number) => phases.find((p) => p.id === String(id))?.endsAt;
    expect(endsAt(early)).toBe("2026-12-05T10:30:00.000Z");
    expect(endsAt(open)).toBe("2026-12-28T00:00:00.000Z");
    // Finished after its end date: the planned end still comes first.
    expect(endsAt(late)).toBe("2026-11-14T00:00:00.000Z");
  });

  it("starts a cycle's date at midnight in the usage time zone (CDEN-309)", async () => {
    const startsAt = async (timeZone: string, startDate: string) => {
      const fake = new FakeItsaplan();
      const id = fake.addCycle("Cycle", startDate, "2026-12-21");
      const phases = await adapter(fake, timeZone).listPhases(itsaplanProject(fake));
      return phases.find((p) => p.id === String(id))?.startsAt;
    };
    expect(await startsAt("America/New_York", "2026-12-08")).toBe("2026-12-08T05:00:00.000Z");
    expect(await startsAt("Asia/Tokyo", "2026-12-08")).toBe("2026-12-07T15:00:00.000Z");
    expect(await startsAt("UTC", "2026-12-08")).toBe("2026-12-08T00:00:00.000Z");
    // DST: New York is UTC-4 in summer, so the offset is the date's own, not a fixed one.
    expect(await startsAt("America/New_York", "2026-07-08")).toBe("2026-07-08T04:00:00.000Z");
    // A full timestamp passes through unchanged.
    expect(await startsAt("America/New_York", "2026-12-08T10:30:00.000Z")).toBe(
      "2026-12-08T10:30:00.000Z",
    );
  });

  it("starts a cycle's date at its first minute on DST-change days (CDEN-316)", async () => {
    const startsAt = async (timeZone: string, startDate: string) => {
      const fake = new FakeItsaplan();
      const id = fake.addCycle("Cycle", startDate, "2027-12-31");
      const phases = await adapter(fake, timeZone).listPhases(itsaplanProject(fake));
      return phases.find((p) => p.id === String(id))?.startsAt;
    };
    for (const [zone, date, expected] of [
      // Midnight is skipped (00:00 -> 01:00): the day starts at 01:00 local.
      ["America/Santiago", "2026-09-06", "2026-09-06T04:00:00.000Z"],
      ["America/Santiago", "2027-09-05", "2027-09-05T04:00:00.000Z"],
      ["America/Havana", "2026-03-08", "2026-03-08T05:00:00.000Z"],
      ["America/Havana", "2027-03-14", "2027-03-14T05:00:00.000Z"],
      // The offset changes during the day: a single offset pass is an hour off.
      ["Pacific/Auckland", "2026-04-05", "2026-04-04T11:00:00.000Z"],
      ["Pacific/Auckland", "2026-09-27", "2026-09-26T12:00:00.000Z"],
      ["Asia/Beirut", "2026-03-29", "2026-03-28T22:00:00.000Z"],
    ] as const) {
      const at = await startsAt(zone, date);
      expect(at, `${zone} ${date}`).toBe(expected);
      expect(dayKey(at ?? "", zone), `${zone} ${date}`).toBe(date);
    }
  });

  it("ends a cycle at the start of its end date in the same zone (CDEN-309)", async () => {
    const fake = new FakeItsaplan();
    const id = fake.addCycle("Cycle", "2026-12-08", "2026-12-21");
    const phases = await adapter(fake, "America/New_York").listPhases(itsaplanProject(fake));
    expect(phases.find((p) => p.id === String(id))?.endsAt).toBe("2026-12-21T05:00:00.000Z");
  });

  it("turns the lifecycle capabilities on for itsaplan and leaves GitHub's off", () => {
    expect(ITSAPLAN_CAPABILITIES).toMatchObject({
      hierarchy: 8,
      phases: true,
      dependencies: true,
      checklists: true,
      priority: true,
    });
    expect(GITHUB_CAPABILITIES).toMatchObject({
      hierarchy: 0,
      phases: false,
      dependencies: false,
      checklists: false,
    });
  });
});

describe("lifecycle projection (CDEN-39)", () => {
  let dir: string;
  let database: Database;
  let events: EventStore;
  let fake: FakeItsaplan;
  let sync: TrackerSync;
  let now: number;
  let github: GithubStore;
  let logs: string[];

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "codeden-lifecycle-"));
    database = openDatabase(join(dir, "codeden.db"));
    events = new EventStore(database.db);
    github = new GithubStore(database.db);
    fake = new FakeItsaplan();
    logs = [];
    now = Date.parse("2026-12-03T10:00:00.000Z");
    sync = new TrackerSync({
      trackers: new TrackerRegistry([adapter(fake)]),
      store: github,
      events,
      projects: () => database.db.select().from(projects).all().map(rowToProject),
      phaseIntervalMs: 15 * 60_000,
      now: () => now,
      log: (line) => logs.push(line),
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
  const issue = (number: number) => github.issue(projectId(), number);
  const links = () =>
    database.db
      .select()
      .from(trackerLinks)
      .all()
      .map((l) => [l.fromKey, l.toKey, l.kind]);

  it("keeps tracker_links, the partner's blockedBy and the parent's counts in step", async () => {
    const epic = fake.addIssue({ title: "Epic" });
    const blocker = fake.addIssue({ title: "Blocker" });
    const child = fake.addIssue({ title: "Child" });
    fake.touch(child.id, (i) => (i.parentId = epic.id));
    const key = (n: number) => `${fake.projectKey}-${n}`;
    await sync.syncProject(projectId());
    expect(issue(epic.sequenceNumber)).toMatchObject({ childCount: 1, openChildCount: 1 });
    expect(issue(child.sequenceNumber)?.blockedBy).toEqual([]);

    // The blocker links itself: only its own marker moves; the child's blockedBy follows.
    fake.linkIssues(blocker.id, child.id, "blocks");
    await sync.syncProject(projectId());
    expect(links()).toEqual([[key(blocker.sequenceNumber), key(child.sequenceNumber), "blocks"]]);
    expect(issue(child.sequenceNumber)?.blockedBy).toEqual([key(blocker.sequenceNumber)]);
    const updated = events.listAfter(0).filter((e) => e.type === "issue.updated");
    expect(updated.at(-1)?.payload).toMatchObject({ changes: ["links"] });

    // Unlinked again, then the child is done: the epic's open count drops.
    fake.unlinkIssues(blocker.id, child.id);
    fake.touch(child.id, (i) => (i.columnId = fake.column("completed")));
    await sync.syncProject(projectId());
    expect(links()).toEqual([]);
    expect(issue(child.sequenceNumber)?.blockedBy).toEqual([]);
    expect(issue(epic.sequenceNumber)).toMatchObject({ childCount: 1, openChildCount: 0 });
  });

  it("refreshes the cycle list into tracker_phases on the slower tick only", async () => {
    fake.addCycle("Cycle 1", "2026-12-01", "2026-12-14");
    fake.addIssue({ title: "One" });
    const cycleReads = () => fake.requests.filter((r) => r.includes("/cycles")).length;
    await sync.syncProject(projectId());
    expect(github.phases(projectId()).map((p) => p.name)).toEqual(["Cycle 1"]);
    expect(cycleReads()).toBe(1);

    fake.addCycle("Cycle 2", "2026-12-15", "2026-12-28");
    now += 60_000;
    await sync.syncProject(projectId());
    expect(cycleReads()).toBe(1);
    now += 15 * 60_000;
    await sync.syncProject(projectId());
    expect(cycleReads()).toBe(2);
    expect(github.phases(projectId()).map((p) => p.name)).toEqual(["Cycle 1", "Cycle 2"]);
  });

  it("reads an issue's cycle name and dates from tracker_phases, not its stale copy (CDEN-158)", async () => {
    const cycle = fake.addCycle("Cycle 1", "2026-12-01", "2026-12-14");
    const one = fake.addIssue({ title: "One" });
    fake.touch(one.id, (i) => (i.cycleId = cycle));
    await sync.syncProject(projectId());
    expect(issue(one.sequenceNumber)?.phase?.name).toBe("Cycle 1");

    // The cycle is renamed and moved; the issue itself does not change. Only the phases refresh.
    const stored = fake.cycles.find((c) => c.id === cycle);
    if (!stored) throw new Error("no cycle");
    Object.assign(stored, { name: "Sprint A", startDate: "2026-12-08", endDate: "2026-12-21" });
    now += 15 * 60_000;
    await sync.syncProject(projectId());
    const moved = {
      id: String(cycle),
      name: "Sprint A",
      startsAt: "2026-12-08T00:00:00.000Z",
      endsAt: "2026-12-21T00:00:00.000Z",
    };
    expect(issue(one.sequenceNumber)?.phase).toEqual(moved);
    expect(github.issues(projectId()).find((i) => i.number === one.sequenceNumber)?.phase).toEqual(
      moved,
    );

    // A cycle no longer listed: the row's own copy stands.
    fake.cycles.splice(0);
    now += 15 * 60_000;
    await sync.syncProject(projectId());
    expect(github.phases(projectId())).toEqual([]);
    expect(issue(one.sequenceNumber)?.phase?.id).toBe(String(cycle));
  });

  it("keeps the stored phases and reports it when the token lacks cycles:read (CDEN-161)", async () => {
    fake.addCycle("Cycle 1", "2026-12-01", "2026-12-14");
    const one = fake.addIssue({ title: "One" });
    await sync.syncProject(projectId());
    expect(github.phases(projectId()).map((p) => p.name)).toEqual(["Cycle 1"]);

    fake.cyclesDenied = "You do not have permission to read cycles";
    // Two names a cycle the cached list lacks, so the issue read asks for the cycles too.
    const two = fake.addIssue({ title: "Two" });
    const later = fake.addCycle("Cycle 2", "2026-12-15", "2026-12-28");
    fake.touch(two.id, (i) => (i.cycleId = later));
    now += 15 * 60_000;
    await sync.syncProject(projectId());
    // The issues still sync; the phases are kept, logged and shown as the sync's last error.
    expect(issue(two.sequenceNumber)?.title).toBe("Two");
    expect(issue(one.sequenceNumber)).toBeDefined();
    expect(github.phases(projectId()).map((p) => p.name)).toEqual(["Cycle 1"]);
    expect(logs.at(-1)).toContain("plan");
    expect(logs.at(-1)).toContain(fake.projectKey);
    expect(logs.at(-1)).toContain("cycles:read");
    expect(sync.status(projectId()).lastError).toContain("cycles:read");

    // Permission back: the next poll reads the cycles and the error clears.
    fake.cyclesDenied = null;
    now += 60_000;
    await sync.syncProject(projectId());
    expect(sync.status(projectId()).lastError).toBeNull();
  });

  it("reads a project with cycles turned off as having no phases (CDEN-161)", async () => {
    fake.addCycle("Cycle 1", "2026-12-01", "2026-12-14");
    fake.addIssue({ title: "One" });
    await sync.syncProject(projectId());
    expect(github.phases(projectId())).toHaveLength(1);

    fake.cyclesDenied = "Cycles are turned off for this project";
    now += 15 * 60_000;
    await sync.syncProject(projectId());
    expect(github.phases(projectId())).toEqual([]);
    expect(sync.status(projectId()).lastError).toBeNull();
    expect(logs).toEqual([]);
  });
});
