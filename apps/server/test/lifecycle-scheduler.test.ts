import {
  type GithubPr,
  type InboxItem,
  Project,
  type RawEventEnvelope,
  type TrackerIssue,
} from "@codeden/contracts";
import { beforeEach, describe, expect, it } from "vitest";
import { notFound } from "../src/services/errors";
import type { NoticeDraft } from "../src/services/orchestration/notices";
import { ItsaplanCycles } from "../src/services/trackers/itsaplan/lifecycle";
import {
  LifecycleScheduler,
  type LifecycleSchedulerDeps,
} from "../src/services/trackers/lifecycle-scheduler";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { schedule } from "../src/services/trackers/scheduler";
import { TestTracker } from "../src/services/trackers/testing/test-tracker";
import type { TrackerRef } from "../src/services/trackers/types";

/**
 * CDEN-65: the shared lifecycle scheduler (FR-L12). Eligibility rules a-d with a reason for each
 * ineligible leaf (FR-F2), ordering by priority, then parent order, then age (FR-F3), and phase
 * close (FR-F6): one summary to the PM's digest and the inbox, and the next cycle eligible when
 * phases advance automatically. Issues come from the TestTracker, as the sync would project them.
 */

const ts = "2026-11-01T00:00:00.000Z";
const NOW = new Date("2026-11-05T12:00:00Z");
const C1 = { id: "1", name: "Cycle 1", startsAt: ts, endsAt: "2026-11-14T00:00:00.000Z" };
const C2 = {
  id: "2",
  name: "Cycle 2",
  startsAt: "2026-11-15T00:00:00.000Z",
  endsAt: "2026-11-28T00:00:00.000Z",
};

function makeProject(
  opts: { workAheadOfPhase?: boolean; advancePhasesAutomatically?: boolean } = {},
): Project {
  return Project.parse({
    id: "p1",
    kind: "local",
    name: "plan",
    slug: "plan",
    path: "/tmp/plan",
    defaultBranch: "main",
    defaultProvider: null,
    autonomy: null,
    timezone: null,
    createdAt: ts,
    updatedAt: ts,
    archivedAt: null,
    tracker: {
      kind: "itsaplan",
      baseUrl: "https://plan.test",
      projectKey: "TT",
      identity: { itsaplanUserId: "u1", username: "codeden", actsAs: "pm" },
      missingLabels: "create",
      ...opts,
    },
  });
}

describe("lifecycle scheduler (CDEN-65)", () => {
  let tracker: TestTracker;
  let project: Project;
  /** Priority per key: the TestTracker has no priority field, the projection does. */
  let priorities: Map<string, string>;

  async function issues(): Promise<TrackerIssue[]> {
    const { issues } = await tracker.sync(project, null);
    return issues.map((i) => ({ ...i, priority: priorities.get(i.key ?? "") ?? null }));
  }

  async function create(
    title: string,
    opts: { parent?: TrackerRef; phase?: string; blockedBy?: TrackerRef[] } = {},
  ): Promise<TrackerRef> {
    const issue = await tracker.createIssue(project, {
      title,
      body: "",
      labels: [],
      parent: opts.parent?.key,
      phase: opts.phase,
      blockedBy: opts.blockedBy?.map((r) => r.key),
    });
    return { number: issue.number, key: issue.key ?? "" };
  }

  async function run(options = { workAheadOfPhase: false, advancePhasesAutomatically: false }) {
    return schedule({
      issues: await issues(),
      phases: await tracker.listPhases(project),
      options,
      now: NOW,
    });
  }

  beforeEach(() => {
    tracker = new TestTracker();
    project = makeProject();
    priorities = new Map();
    tracker.addPhase(project, C1);
    tracker.addPhase(project, C2);
  });

  it("applies rules a-d and says why each ineligible leaf waits", async () => {
    const epic = await create("Epic");
    const first = await create("First", { parent: epic, phase: "1" });
    const second = await create("Second", { parent: epic, phase: "1", blockedBy: [first] });
    const later = await create("Later", { parent: epic, phase: "2" });
    const backlog = tracker.seed(project, { title: "Someday", stateType: "backlog" });
    const dropped = await create("Dropped epic");
    const orphan = await create("Under dropped", { parent: dropped });
    await create("Under dropped 2", { parent: dropped });
    await tracker.setStatus(project, dropped, "canceled");
    const done = await create("Done", { phase: "1" });
    await tracker.setStatus(project, done, "completed");

    const s = await run();
    const byKey = new Map(s.leaves.map((l) => [l.key, l]));
    expect(s.activePhase?.id).toBe("1");
    // Epics are not leaves.
    expect(byKey.has(epic.key)).toBe(false);
    expect(byKey.get(first.key)).toMatchObject({ eligible: true, rank: 1, reasons: [] });
    expect(byKey.get(second.key)?.reasons).toEqual([
      { code: "blocked", text: `waiting on ${first.key}`, keys: [first.key] },
    ]);
    expect(byKey.get(later.key)?.reasons).toEqual([
      { code: "other_phase", text: "next cycle (Cycle 2)", keys: [] },
    ]);
    expect(byKey.get(backlog.key)?.reasons.map((r) => r.code)).toEqual(["backlog"]);
    expect(byKey.get(orphan.key)?.reasons).toEqual([
      { code: "canceled_ancestor", text: `${dropped.key} is canceled`, keys: [dropped.key] },
    ]);
    expect(byKey.get(done.key)?.reasons.map((r) => r.code)).toEqual(["closed"]);
    // Eligible first, by rank.
    expect(s.leaves[0]?.key).toBe(first.key);

    // The blocker closes: the second leaf is eligible.
    await tracker.setStatus(project, first, "completed");
    expect((await run()).leaves.find((l) => l.key === second.key)?.eligible).toBe(true);
    // Work ahead of phase: later cycles are eligible too.
    const ahead = await run({ workAheadOfPhase: true, advancePhasesAutomatically: false });
    expect(ahead.leaves.find((l) => l.key === later.key)?.eligible).toBe(true);
  });

  it("orders eligible leaves by priority, then parent order, then age", async () => {
    const lowEpic = await create("Low epic");
    const highEpic = await create("High epic");
    priorities.set(lowEpic.key, "low");
    priorities.set(highEpic.key, "high");
    const oldLow = await create("Old, under the low epic", { parent: lowEpic });
    const young = await create("Young, under the high epic", { parent: highEpic });
    const younger = await create("Younger, under the high epic", { parent: highEpic });
    const urgent = await create("Urgent, under the low epic", { parent: lowEpic });
    for (const r of [oldLow, young, younger]) priorities.set(r.key, "medium");
    priorities.set(urgent.key, "urgent");

    const ranked = (await run()).leaves.filter((l) => l.eligible).map((l) => l.key);
    expect(ranked).toEqual([urgent.key, young.key, younger.key, oldLow.key]);
  });

  describe("as a service", () => {
    let inbox: Map<string, InboxItem>;
    let notices: Array<{ draft: NoticeDraft; wake: boolean }>;
    let prs: GithubPr[];
    let current: TrackerIssue[];
    let phases: Array<typeof C1>;

    function service(
      p: Project,
      t: TestTracker = tracker,
      extra: Partial<LifecycleSchedulerDeps> = {},
    ) {
      return new LifecycleScheduler({
        trackers: new TrackerRegistry([t]),
        projects: { get: () => p },
        store: {
          issues: () => current,
          phases: () => phases,
          prs: () => prs,
        },
        inbox: {
          find: (id) => inbox.get(id),
          put: (item) => {
            inbox.set(item.id, item);
            return item;
          },
        },
        notify: (draft, wake) => notices.push({ draft, wake }),
        spend: (_day, _project, sessions) => sessions.size * 0.5,
        now: () => NOW,
        ...extra,
      });
    }

    beforeEach(() => {
      inbox = new Map();
      notices = [];
      prs = [];
      current = [];
      phases = [C1, C2];
    });

    it("sends one phase summary when the cycle's leaves are all closed, and advances when asked", async () => {
      const a = await create("A", { phase: "1" });
      const b = await create("B", { phase: "1" });
      const next = await create("Next", { phase: "2" });
      const followUp = await create("Found meanwhile");
      await tracker.setStatus(project, a, "completed");
      await tracker.setStatus(project, b, "completed");
      current = (await issues()).map((i) => (i.key === a.key ? { ...i, sessionIds: ["s1"] } : i));
      prs = [
        {
          number: 12,
          title: "A",
          state: "merged",
          url: "https://github.com/o/r/pull/12",
          linkedIssues: [a.number],
          sessionId: null,
        } as unknown as GithubPr,
      ];

      // Without advancing: one summary, the next cycle stays closed.
      const plain = service(project);
      plain.checkPhases(project.id);
      plain.checkPhases(project.id);
      expect([...inbox.keys()]).toEqual([`inbox:phase-closed:${project.id}:1`]);
      expect(notices).toHaveLength(1);
      const [sent] = notices;
      expect(sent?.wake).toBe(true);
      expect(sent?.draft).toMatchObject({
        type: "phase.closed",
        target: "pm",
        data: {
          phase: { id: "1", name: "Cycle 1" },
          closedLeaves: 2,
          mergedPrs: [{ number: 12 }],
          followUps: [{ key: followUp.key }],
          spendUsd: 0.5,
          nextPhase: null,
        },
      });
      expect(inbox.get(`inbox:phase-closed:${project.id}:1`)?.body).toContain("Merged PRs: #12 A.");
      expect(plain.eligibility(project)?.get(next.number)?.eligible).toBe(false);

      // Advancing: the next cycle's leaves are eligible.
      inbox.clear();
      notices = [];
      const advancing = makeProject({ advancePhasesAutomatically: true });
      const svc = service(advancing);
      svc.checkPhases(advancing.id);
      expect(notices[0]?.draft).toMatchObject({ data: { nextPhase: { id: "2" } } });
      expect(svc.eligibility(advancing)?.get(next.number)?.eligible).toBe(true);
    });

    it("counts the phase spend from the phase start's day in the usage zone (CDEN-243)", async () => {
      // 03:30 UTC on 10 March is 23:30 on 9 March in New York: the spend starts on the 9th.
      phases = [{ ...C1, startsAt: "2026-03-10T03:30:00.000Z" }, C2];
      const a = await create("A", { phase: "1" });
      await tracker.setStatus(project, a, "completed");
      current = (await issues()).map((i) => (i.key === a.key ? { ...i, sessionIds: ["s1"] } : i));
      const days: string[] = [];
      const svc = service(project, tracker, {
        timeZone: () => "America/New_York",
        spend: (day) => {
          days.push(day);
          return 1.25;
        },
      });
      svc.checkPhases(project.id);
      expect(days).toEqual(["2026-03-09"]);
      expect(notices[0]?.draft).toMatchObject({ data: { spendUsd: 1.25 } });
    });

    it("counts spend and follow-ups from an itsaplan cycle's local start day (CDEN-243, CDEN-309)", async () => {
      // itsaplan lists the cycle with date-only dates; the phase starts at midnight in New York.
      const zone = () => "America/New_York";
      const client = {
        get: async () => [
          { id: 1, name: "Cycle 1", startDate: "2026-12-08", endDate: "2026-12-21" },
        ],
      } as unknown as ConstructorParameters<typeof ItsaplanCycles>[0];
      const [cycle] = await new ItsaplanCycles(client, "TT", zone).list();
      if (!cycle) throw new Error("no cycle");
      phases = [cycle as typeof C1];
      const a = await create("A", { phase: "1" });
      const early = await create("Before the cycle");
      const late = await create("In the cycle");
      await tracker.setStatus(project, a, "completed");
      const createdAt = new Map([
        [early.key, "2026-12-08T04:30:00.000Z"], // 23:30 on 7 December in New York
        [late.key, "2026-12-08T05:30:00.000Z"], // 00:30 on 8 December
      ]);
      current = (await issues()).map((i) => ({
        ...i,
        createdAt: createdAt.get(i.key ?? "") ?? i.createdAt,
        sessionIds: i.key === a.key ? ["s1"] : i.sessionIds,
      }));
      const days: string[] = [];
      const svc = service(project, tracker, {
        timeZone: zone,
        now: () => new Date("2026-12-22T12:00:00Z"),
        spend: (day) => {
          days.push(day);
          return 1;
        },
      });
      svc.checkPhases(project.id);
      expect(days).toEqual(["2026-12-08"]);
      expect(notices[0]?.draft).toMatchObject({ data: { followUps: [{ key: late.key }] } });
    });

    it("prompts the PM when a leaf is unblocked, waking it only when the leaf is eligible", async () => {
      const blocker = await create("Blocker", { phase: "1" });
      const now = await create("Now", { phase: "1", blockedBy: [blocker] });
      const later = await create("Later", { phase: "2", blockedBy: [blocker] });
      await tracker.setStatus(project, blocker, "completed");
      current = await issues();
      const svc = service(project);
      const event = (issue: TrackerIssue): RawEventEnvelope =>
        ({
          type: "issue.unblocked",
          payload: { issue, by: blocker.key },
        }) as unknown as RawEventEnvelope;
      const issue = (ref: TrackerRef) =>
        current.find((i) => i.number === ref.number) as TrackerIssue;
      svc.onEvents([event(issue(now)), event(issue(later))]);

      expect(notices.map((n) => [n.draft.type, n.wake])).toEqual([
        ["issue.unblocked", true],
        ["issue.unblocked", false],
      ]);
      expect(notices[1]?.draft).toMatchObject({
        data: { eligible: false, reasons: ["next cycle (Cycle 2)"], by: blocker.key },
      });
    });

    it("skips a deleted project quietly but logs any other failure to read it (CDEN-244)", async () => {
      const logs: string[] = [];
      const withGet = (get: () => Project) =>
        new LifecycleScheduler({
          trackers: new TrackerRegistry([tracker]),
          projects: { get },
          store: { issues: () => current, phases: () => [C1, C2], prs: () => prs },
          inbox: { find: () => undefined, put: (item) => item },
          notify: (draft, wake) => notices.push({ draft, wake }),
          log: (msg) => logs.push(msg),
        });
      const deleted = withGet(() => {
        throw notFound("No project p1", "project_not_found");
      });
      expect(() => deleted.checkPhases("p1")).not.toThrow();
      const broken = withGet(() => {
        throw new Error("database is locked");
      });
      expect(() => broken.checkPhases("p1")).toThrow("database is locked");
      const issue = { projectId: "p1", number: 1 } as TrackerIssue;
      broken.onEvents([
        { type: "issue.unblocked", payload: { issue, by: "TT-2" } } as unknown as RawEventEnvelope,
      ]);
      deleted.onEvents([
        { type: "issue.unblocked", payload: { issue, by: "TT-2" } } as unknown as RawEventEnvelope,
      ]);
      await new Promise((r) => setImmediate(r));
      expect(logs).toEqual([
        "lifecycle scheduler: database is locked",
        "lifecycle scheduler: phase check: database is locked",
      ]);
      expect(notices).toHaveLength(0);
    });

    it("leaves trackers without a lifecycle alone (GitHub keeps today's behaviour)", async () => {
      const flat = new TestTracker({
        capabilities: { hierarchy: 0, dependencies: false, phases: false },
      });
      const ref = flat.seed(project, { title: "Flat" });
      await flat.setStatus(project, ref, "completed");
      current = (await flat.sync(project, null)).issues;
      const svc = service(project, flat);
      expect(svc.schedule(project)).toBeNull();
      expect(svc.eligibility(project)).toBeNull();
      svc.checkPhases(project.id);
      expect(inbox.size).toBe(0);
      expect(notices).toHaveLength(0);
    });
  });
});
