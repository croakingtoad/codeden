import {
  FactoryLimits,
  type GithubPr,
  type InboxItem,
  Project,
  type RawEventEnvelope,
  type Session,
} from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { PrFollowUp } from "../src/services/github/follow-up";
import { closingLines } from "../src/services/github/graphql";
import { TrackerIssuesPort } from "../src/services/orchestration/issues-port";
import { parseClosingRefs } from "../src/services/trackers/itsaplan/write";
import { type IssueSerializer, TrackerStatusMoves } from "../src/services/trackers/status-moves";
import { TestTracker } from "../src/services/trackers/testing/test-tracker";
import type { TrackerRef, TrackerStateType } from "../src/services/trackers/types";
import { sampleSession } from "./helpers";

/**
 * CDEN-34: the plan §5.2 status moves for trackers with status columns (FR-W1, FR-W2, NFR-5).
 * Every move goes by stateType and is idempotent; GitHub Issues (no columns) keeps today's
 * open/closed behaviour.
 */

const ts = "2026-12-01T10:00:00.000Z";
const project = Project.parse({
  id: "p-tt",
  kind: "github",
  github: {
    owner: "acme",
    repo: "app",
    remoteUrl: "https://github.com/acme/app.git",
    defaultBranch: "main",
  },
  tracker: {
    kind: "itsaplan",
    baseUrl: "https://plan.test",
    projectKey: "TT",
    identity: { itsaplanUserId: "u1", username: "codeden", actsAs: "pm" },
    missingLabels: "create",
  },
  name: "App",
  slug: "app",
  path: "/tmp/app",
  isGitRepo: true,
  defaultBranch: "main",
  defaultProvider: "fake",
  autonomy: null,
  autonomyMode: "assisted",
  factoryLimits: FactoryLimits.parse({}),
  timezone: null,
  createdAt: ts,
  updatedAt: ts,
  archivedAt: null,
});

function setup(opts: { columns?: boolean; refuseOpenChecklist?: boolean } = {}) {
  const tracker = new TestTracker({
    capabilities: opts.columns === false ? { statusColumns: false } : {},
    refuseOpenChecklist: opts.refuseOpenChecklist,
  });
  tracker.parseClosingRefs = (text) => parseClosingRefs(text);
  const keys = new Map<number, string>();
  const store = {
    issue: (_p: string, n: number) => (keys.has(n) ? { key: keys.get(n) ?? "" } : undefined),
    issues: () => [],
  };
  const inbox = new Map<string, InboxItem>();
  const inboxPort = {
    find: (id: string) => inbox.get(id),
    put: (item: InboxItem) => {
      inbox.set(item.id, item);
      return item;
    },
  };
  const moves = new TrackerStatusMoves({
    trackers: { forProject: () => tracker },
    projects: { get: () => project },
    store,
    inbox: inboxPort,
  });
  const port = new TrackerIssuesPort({ forProject: () => tracker } as never, store as never, moves);
  const seed = (title: string, stateType?: TrackerStateType, checklist?: string[]) => {
    const ref = tracker.seed(project, { title, stateType, checklist });
    keys.set(ref.number, ref.key);
    return ref;
  };
  const comments = async (ref: TrackerRef) =>
    (await tracker.getIssue(project, ref)).recentComments.map((c) => c.body);
  const state = (ref: TrackerRef) => tracker.stateTypeOf(project, ref);
  return { tracker, moves, port, seed, comments, state, inbox, inboxPort, store };
}

/** Lets `onEvents` work (scheduled with `setImmediate`) run to the end. */
async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
}

const sessionCreated = (ref: TrackerRef): RawEventEnvelope =>
  ({
    type: "session.created",
    sessionId: "s1",
    payload: {
      session: {
        ...sampleSession,
        id: "s1",
        projectId: project.id,
        issue: { number: ref.number, key: ref.key, url: "https://tracker.test/x" },
      },
    },
  }) as never;

const itemUpdated = (
  ref: TrackerRef,
  stage: string,
  extra: Record<string, unknown> = {},
  previousStage?: string,
): RawEventEnvelope =>
  ({
    type: "factory.item.updated",
    sessionId: null,
    payload: {
      item: {
        id: "item-1",
        projectId: project.id,
        stage,
        reason: null,
        failureKind: null,
        issue: { number: ref.number, key: ref.key, url: "https://tracker.test/x" },
        ...extra,
      },
      previousStage,
    },
  }) as never;

describe("triage moves (FR-W1)", () => {
  it("ready moves to unstarted only out of the backlog", async () => {
    const env = setup();
    const backlog = env.seed("In triage", "backlog");
    const started = env.seed("Already going", "started");
    await env.port.triageIssue(project, backlog.number, { decision: "ready" });
    await env.port.triageIssue(project, started.number, { decision: "ready" });
    expect(env.state(backlog)).toBe("unstarted");
    expect(env.state(started)).toBe("started");
  });

  it("needs_info stays open with a comment; unsafe and out_of_scope are canceled", async () => {
    const env = setup();
    const vague = env.seed("Vague", "backlog");
    const risky = env.seed("Risky", "backlog");
    const elsewhere = env.seed("Elsewhere", "backlog");
    const asked = await env.port.triageIssue(project, vague.number, { decision: "needs_info" });
    await env.port.triageIssue(project, risky.number, { decision: "unsafe" });
    await env.port.triageIssue(project, elsewhere.number, { decision: "out_of_scope" });
    expect(asked.closed).toBe(false);
    expect(env.state(vague)).toBe("backlog");
    expect(await env.comments(vague)).toHaveLength(1);
    expect(env.state(risky)).toBe("canceled");
    expect(env.state(elsewhere)).toBe("canceled");
  });

  it("duplicate links the issue it duplicates, then cancels", async () => {
    const env = setup();
    const original = env.seed("Original");
    const copy = env.seed("Copy", "backlog");
    await env.port.triageIssue(project, copy.number, {
      decision: "duplicate",
      duplicateOf: original.number,
    });
    expect(env.state(copy)).toBe("canceled");
    expect((await env.tracker.getIssue(project, copy)).links).toContainEqual({
      kind: "duplicates",
      key: original.key,
    });
  });

  it("duplicate with no duplicateOf is refused and leaves the issue untouched", async () => {
    const env = setup();
    const copy = env.seed("Copy", "backlog");
    await expect(
      env.port.triageIssue(project, copy.number, {
        decision: "duplicate",
        labels: ["duplicate"],
        comment: "Same as another one",
      }),
    ).rejects.toMatchObject({ status: 400, code: "duplicate_without_original" });
    const issue = await env.tracker.getIssue(project, copy);
    expect(env.state(copy)).toBe("backlog");
    expect(issue.recentComments).toEqual([]);
    expect(issue.labels).toEqual([]);
    expect(issue.links ?? []).toEqual([]);
  });

  it("GitHub Issues keeps today's behaviour: only `close` closes, by the decision", async () => {
    const env = setup({ columns: false });
    const ready = env.seed("Ready");
    const declined = env.seed("Declined");
    const unsafe = env.seed("Unsafe");
    const r = await env.port.triageIssue(project, ready.number, { decision: "ready" });
    const d = await env.port.triageIssue(project, declined.number, {
      decision: "out_of_scope",
      close: true,
    });
    const u = await env.port.triageIssue(project, unsafe.number, { decision: "unsafe" });
    expect([r.closed, d.closed, u.closed]).toEqual([false, true, false]);
    expect((await env.tracker.getIssue(project, declined)).stateReason).toBe("not_planned");
    // needs_info adds no comment of CodeDen's own on GitHub.
    const n = env.seed("Unclear");
    await env.port.triageIssue(project, n.number, { decision: "needs_info" });
    expect(await env.comments(n)).toEqual([]);
  });
});

describe("work moves (FR-W1)", () => {
  it("a session started on an issue moves it to started, once", async () => {
    const env = setup();
    const ref = env.seed("Build it");
    env.moves.onEvents([sessionCreated(ref)]);
    await settle();
    expect(env.state(ref)).toBe("started");
    expect(await env.moves.move(project, ref, "started")).toBe("unchanged");
  });

  it("never reopens a finished issue when work starts on it", async () => {
    const env = setup();
    const ref = env.seed("Done already", "completed");
    env.moves.onEvents([sessionCreated(ref), itemUpdated(ref, "building")]);
    await settle();
    expect(env.state(ref)).toBe("completed");
  });

  it("the factory starting starts the issue; giving up puts it back with one comment", async () => {
    const env = setup();
    const ref = env.seed("Factory work");
    env.moves.onEvents([itemUpdated(ref, "building")]);
    await settle();
    expect(env.state(ref)).toBe("started");

    const failed = itemUpdated(ref, "failed", {
      reason: "CI failed 3 times",
      failureKind: "checks",
    });
    env.moves.onEvents([failed]);
    await settle();
    // The same item updated again (a note changes): nothing more.
    env.moves.onEvents([
      itemUpdated(ref, "failed", { reason: "CI failed 3 times", failureKind: "checks" }, "failed"),
    ]);
    await settle();
    expect(env.state(ref)).toBe("unstarted");
    const said = await env.comments(ref);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("gave up on this issue");
    expect(said[0]).toContain("CI failed 3 times");
  });

  it("an update that keeps a given-up stage moves nothing, even after a restart (CDEN-139)", async () => {
    // A fresh TrackerStatusMoves, as after a restart: it remembers nothing of the item.
    const env = setup();
    const ref = env.seed("Failed before the restart", "started");
    const extra = { reason: "CI failed 3 times", failureKind: "checks" };
    env.moves.onEvents([itemUpdated(ref, "failed", extra, "failed")]);
    env.moves.onEvents([itemUpdated(ref, "rejected", { reason: "Dismissed" }, "rejected")]);
    await settle();
    expect(env.state(ref)).toBe("started");
    expect(await env.comments(ref)).toEqual([]);
  });

  it("a real stage change still gives up, on a fresh instance too (CDEN-139)", async () => {
    const env = setup();
    const ref = env.seed("Failing now", "started");
    const extra = { reason: "CI failed 3 times", failureKind: "checks" };
    env.moves.onEvents([itemUpdated(ref, "failed", extra, "building")]);
    await settle();
    expect(env.state(ref)).toBe("unstarted");
    expect(await env.comments(ref)).toHaveLength(1);
  });

  it("a drop puts a started issue back; an infrastructure failure leaves it started", async () => {
    const env = setup();
    const infra = env.seed("Infra");
    const dropped = env.seed("Dropped");
    env.moves.onEvents([
      itemUpdated(infra, "building", { id: "a" }),
      itemUpdated(dropped, "building", { id: "b" }),
    ]);
    await settle();
    env.moves.onEvents([
      itemUpdated(infra, "failed", { id: "a", failureKind: "infrastructure" }),
      itemUpdated(dropped, "rejected", { id: "b", reason: "Dismissed by you" }),
    ]);
    await settle();
    expect(env.state(infra)).toBe("started");
    expect(env.state(dropped)).toBe("unstarted");
    expect((await env.comments(dropped))[0]).toContain("dropped this issue");
  });

  it("a rejected item whose issue CodeDen never started leaves the issue alone", async () => {
    const env = setup();
    const closed = env.seed("Closed by hand", "canceled");
    env.moves.onEvents([itemUpdated(closed, "rejected", { reason: "The issue was closed" })]);
    await settle();
    expect(env.state(closed)).toBe("canceled");
    expect(await env.comments(closed)).toEqual([]);
  });

  it("does nothing on a tracker without status columns", async () => {
    const env = setup({ columns: false });
    const ref = env.seed("GitHub issue");
    env.moves.onEvents([sessionCreated(ref), itemUpdated(ref, "building")]);
    await settle();
    expect(env.state(ref)).toBe("unstarted");
    expect(await env.moves.move(project, ref, "canceled")).toBe("no_columns");
  });
});

describe("one issue's event moves run in order (NFR-5, CDEN-138)", () => {
  /** Holds every `setStatus` to `status` until `open()`, as a slow tracker request would. */
  function gate(env: ReturnType<typeof setup>, status: string) {
    let open!: () => void;
    const opened = new Promise<void>((r) => {
      open = r;
    });
    const setStatus = env.tracker.setStatus.bind(env.tracker);
    env.tracker.setStatus = async (p, ref, s, opts) => {
      if (s === status) await opened;
      return setStatus(p, ref, s, opts);
    };
    return open;
  }

  const queued = (env: ReturnType<typeof setup>) => env.moves.pendingIssues();

  it("a start and a give-up arriving back to back end given up, with the give-up comment", async () => {
    const env = setup();
    const ref = env.seed("Raced");
    const open = gate(env, "started");
    env.moves.onEvents([itemUpdated(ref, "building")]);
    env.moves.onEvents([itemUpdated(ref, "failed", { reason: "Stuck", failureKind: "checks" })]);
    await settle();
    // The start's request is still out: the give-up waits for it instead of reading the column.
    expect(env.state(ref)).toBe("unstarted");
    expect(await env.comments(ref)).toEqual([]);
    open();
    await settle();
    expect(env.state(ref)).toBe("unstarted");
    const said = await env.comments(ref);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("gave up on this issue and put it back to do: Stuck");
    expect(queued(env)).toBe(0);
  });

  it("moves for different issues do not wait behind each other", async () => {
    const env = setup();
    const slow = env.seed("Slow");
    const other = env.seed("Other", "started");
    const open = gate(env, "started");
    env.moves.onEvents([
      itemUpdated(slow, "building", { id: "a" }),
      itemUpdated(other, "rejected", { id: "b", reason: "Dismissed by you" }),
    ]);
    await settle();
    expect(env.state(other)).toBe("unstarted");
    expect(env.state(slow)).toBe("unstarted");
    open();
    await settle();
    expect(env.state(slow)).toBe("started");
    expect(queued(env)).toBe(0);
  });

  it("a move that throws does not stall the next one for the issue", async () => {
    const env = setup();
    const logged: string[] = [];
    const moves = new TrackerStatusMoves({
      trackers: { forProject: () => env.tracker },
      projects: { get: () => project },
      store: env.store,
      inbox: env.inboxPort,
      log: (m) => logged.push(m),
    });
    const ref = env.seed("Flaky");
    const setStatus = env.tracker.setStatus.bind(env.tracker);
    let calls = 0;
    env.tracker.setStatus = async (p, r, s, opts) => {
      if (calls++ === 0) throw new Error("tracker down");
      return setStatus(p, r, s, opts);
    };
    moves.onEvents([itemUpdated(ref, "building"), sessionCreated(ref)]);
    await settle();
    expect(logged).toEqual(["tracker status move (factory.item.updated): tracker down"]);
    expect(env.state(ref)).toBe("started");
    expect(moves.pendingIssues()).toBe(0);
  });
});

describe("merged PR and the checklist (FR-W1, FR-W2)", () => {
  const mergedPr: GithubPr = {
    id: `${project.id}:40`,
    projectId: project.id,
    number: 40,
    title: "feat: export",
    state: "merged",
    url: "https://github.com/acme/app/pull/40",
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
    closingLines: [],
    sessionId: "s1",
    createdAt: ts,
    updatedAt: ts,
    mergedAt: ts,
    closedAt: ts,
  };

  function followUp(env: ReturnType<typeof setup>, serialize?: IssueSerializer) {
    const current: Session = { ...sampleSession, id: "s1", status: "running" };
    return new PrFollowUp({
      repo: {
        find: () => ({ session: current }),
        update: (_id: string, fn: (s: Session) => Session) => fn(current),
      },
      inbox: { dismissRequestsForSession: () => undefined, ...env.inboxPort },
      issuesOf: () => ({ project, tracker: env.tracker }),
      store: env.store,
      serialize,
    } as never);
  }

  it("completes a started issue with one 'Resolved by' comment, and is idempotent", async () => {
    const env = setup();
    const ref = env.seed("Export", "started");
    const pr = { ...mergedPr, closingLines: closingLines(`Fixes ${ref.key}`) };
    await followUp(env).handle("pr.merged", pr);
    await followUp(env).handle("pr.merged", pr);
    expect(env.state(ref)).toBe("completed");
    const said = await env.comments(ref);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(`Resolved by [#40](${pr.url})`);
  });

  it("leaves an issue with an open checklist started: one comment, one inbox item", async () => {
    const env = setup({ refuseOpenChecklist: true });
    const ref = env.seed("Export", "started", ["works", "tested"]);
    const pr = { ...mergedPr, closingLines: closingLines(`Fixes ${ref.key}`) };
    await followUp(env).handle("pr.merged", pr);
    await followUp(env).handle("pr.merged", pr);
    expect(env.state(ref)).toBe("started");
    const said = await env.comments(ref);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("still has open checklist items");
    const items = [...env.inbox.values()];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ status: "open", projectId: project.id });
    expect(items[0]?.issue?.key).toBe(ref.key);
  });

  it("a direct move to completed never forces an open checklist", async () => {
    const env = setup({ refuseOpenChecklist: true });
    const ref = env.seed("Criteria", "started", ["one"]);
    expect(await env.moves.move(project, ref, "completed")).toBe("checklist_open");
    expect(await env.moves.move(project, ref, "completed")).toBe("checklist_open");
    expect(env.state(ref)).toBe("started");
    expect(await env.comments(ref)).toHaveLength(1);
    expect(env.inbox.size).toBe(1);
  });

  describe("every move of one issue shares its chain (CDEN-154)", () => {
    /**
     * A tracker whose `setStatus` reads the column, then writes it in a second, slow request (as
     * the itsaplan adapter does). The give-up's write waits for `open()` after its read passed.
     */
    function slowGiveUp(env: ReturnType<typeof setup>) {
      let open!: () => void;
      const opened = new Promise<void>((r) => {
        open = r;
      });
      const setStatus = env.tracker.setStatus.bind(env.tracker);
      env.tracker.setStatus = async (p, ref, s, opts) => {
        if (s !== "unstarted") return setStatus(p, ref, s, opts);
        const from = env.tracker.stateTypeOf(p, ref);
        if (from === s || (opts?.onlyFrom && !opts.onlyFrom.includes(from))) return false;
        await opened;
        return setStatus(p, ref, s);
      };
      return open;
    }

    it("a give-up racing the merge's completion never reopens the merged issue", async () => {
      const env = setup();
      const ref = env.seed("Merged", "started");
      const open = slowGiveUp(env);
      env.moves.onEvents([itemUpdated(ref, "failed", { reason: "Stuck", failureKind: "checks" })]);
      await settle();
      // The give-up has read "started" and its write is still out when the PR merges.
      const pr = { ...mergedPr, closingLines: closingLines(`Fixes ${ref.key}`) };
      const merging = followUp(env, (p, n, fn) => env.moves.serialize(p, n, fn)).handle(
        "pr.merged",
        pr,
      );
      await settle();
      open();
      await merging;
      await settle();
      expect(env.state(ref)).toBe("completed");
    });

    it("a move made from inside a step of the issue's chain runs at once", async () => {
      const env = setup();
      const ref = env.seed("Nested");
      const outcome = await env.moves.serialize(project.id, ref.number, () =>
        env.moves.move(project, ref, "started"),
      );
      expect(outcome).toBe("moved");
      expect(env.state(ref)).toBe("started");
    });
  });
});
