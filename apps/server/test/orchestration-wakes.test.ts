import type { RawEventEnvelope, Session } from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deriveNotices } from "../src/services/orchestration/notices";
import { type WakeResult, WakeScheduler } from "../src/services/orchestration/wake-scheduler";
import { sampleSession } from "./helpers";

describe("wake scheduler (§8.2 batching, debounce, loop guard)", () => {
  beforeEach(() => vi.useFakeTimers({ now: 0 }));
  afterEach(() => vi.useRealTimers());

  const scheduler = (results: WakeResult[] = [], opts = {}) => {
    const fired: string[] = [];
    const s = new WakeScheduler(
      async (key) => {
        fired.push(key);
        return results.shift() ?? "sent";
      },
      { debounceMs: 5_000, maxWaitMs: 30_000, maxWakes: 2, windowMs: 60_000, ...opts },
    );
    return { s, fired };
  };

  it("batches notices that arrive close together into one wake", async () => {
    const { s, fired } = scheduler();
    s.request("pm:p1");
    await vi.advanceTimersByTimeAsync(3_000);
    s.request("pm:p1");
    await vi.advanceTimersByTimeAsync(3_000);
    s.request("pm:p1");
    expect(fired).toEqual([]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fired).toEqual(["pm:p1"]);
    expect(s.isPending("pm:p1")).toBe(false);
  });

  it("never holds a notice longer than maxWait while more keep arriving", async () => {
    const { s, fired } = scheduler();
    for (let t = 0; t < 40_000; t += 4_000) {
      s.request("pm:p1");
      await vi.advanceTimersByTimeAsync(4_000);
    }
    expect(fired.length).toBeGreaterThanOrEqual(1);
    expect(fired[0]).toBe("pm:p1");
  });

  it("keys targets separately", async () => {
    const { s, fired } = scheduler();
    s.request("pm:p1");
    s.request("orchestrator");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fired.sort()).toEqual(["orchestrator", "pm:p1"]);
  });

  it("wakes again for a notice that arrives while a wake is in flight", async () => {
    // The in-flight wake read the notices before this one arrived, so it must not be lost
    // when that wake succeeds (it used to be: the PM never heard its agent had finished).
    const fired: string[] = [];
    let settle: (result: WakeResult) => void = () => undefined;
    const s = new WakeScheduler(
      (key) => {
        fired.push(key);
        return fired.length === 1 ? new Promise((r) => (settle = r)) : Promise.resolve("sent");
      },
      { debounceMs: 5_000, maxWaitMs: 30_000 },
    );
    s.request("pm:p1");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fired).toEqual(["pm:p1"]);
    s.request("pm:p1"); // arrives mid-wake
    settle("sent");
    await vi.advanceTimersByTimeAsync(0);
    expect(s.isPending("pm:p1")).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fired).toEqual(["pm:p1", "pm:p1"]);
    expect(s.isPending("pm:p1")).toBe(false);
  });

  it("retries a busy target after the debounce", async () => {
    const { s, fired } = scheduler(["busy", "sent"]);
    s.request("pm:p1");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fired).toEqual(["pm:p1"]);
    expect(s.isPending("pm:p1")).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fired).toEqual(["pm:p1", "pm:p1"]);
    expect(s.isPending("pm:p1")).toBe(false);
  });

  it("backs off on a target that stays busy and gives up after maxBusyRetries", async () => {
    const gaveUp: string[] = [];
    const { s, fired } = scheduler(Array(10).fill("busy"), {
      maxRetryMs: 20_000,
      maxBusyRetries: 3,
      onGaveUp: (key: string) => gaveUp.push(key),
    });
    s.request("pm:p1");
    await vi.advanceTimersByTimeAsync(5_000); // first attempt: busy -> retry in 5 s
    await vi.advanceTimersByTimeAsync(5_000); // second: busy -> retry in 10 s
    expect(fired).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(9_000);
    expect(fired).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(1_000); // third: busy -> retry in 20 s (capped)
    expect(fired).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(20_000); // fourth: busy -> gives up
    expect(fired).toHaveLength(4);
    expect(gaveUp).toEqual(["pm:p1"]);
    expect(s.isPending("pm:p1")).toBe(false);
    await vi.advanceTimersByTimeAsync(120_000);
    expect(fired).toHaveLength(4);
  });

  it("holds wakes beyond the loop guard until the window frees up", async () => {
    const suppressed: string[] = [];
    const { s, fired } = scheduler([], { onSuppressed: (key: string) => suppressed.push(key) });
    for (let i = 0; i < 2; i += 1) {
      s.request("pm:p1");
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(fired).toHaveLength(2);
    expect(s.allowed("pm:p1")).toBe(false);
    s.request("pm:p1");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fired).toHaveLength(2);
    expect(suppressed).toEqual(["pm:p1"]);
    // The first wake (t=5s) leaves the 60 s window at t=65s.
    await vi.advanceTimersByTimeAsync(55_000);
    expect(fired).toHaveLength(3);
  });

  it("counts direct messages against the guard", () => {
    const { s } = scheduler();
    s.recordWake("orchestrator");
    s.recordWake("orchestrator");
    expect(s.allowed("orchestrator")).toBe(false);
    expect(s.allowed("pm:p1")).toBe(true);
  });

  it("says when the guard frees up, and forgets the count when a person steps in", async () => {
    const { s, fired } = scheduler();
    expect(s.freeAt("pm:p1")).toBe(0);
    for (let i = 0; i < 2; i += 1) {
      s.request("pm:p1");
      await vi.advanceTimersByTimeAsync(5_000);
    }
    expect(s.freeAt("pm:p1")).toBe(65_000); // the first wake (t=5s) leaves the 60 s window
    s.request("pm:p1");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fired).toHaveLength(2); // held back
    s.reset("pm:p1");
    expect(s.allowed("pm:p1")).toBe(true);
    await vi.advanceTimersByTimeAsync(5_000); // released after the quiet period, not at t=65s
    expect(fired).toHaveLength(3);
    s.reset("orchestrator"); // nothing pending: a no-op
    expect(s.isPending("orchestrator")).toBe(false);
  });

  it("drops a wake with nothing left to deliver", async () => {
    const { s, fired } = scheduler(["empty"]);
    s.request("pm:p1");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(fired).toEqual(["pm:p1"]);
    expect(s.isPending("pm:p1")).toBe(false);
    expect(s.allowed("pm:p1")).toBe(true);
  });
});

describe("typed notices from events (§8.2 step 4)", () => {
  const ts = "2026-11-07T10:00:00.000Z";
  const agent: Session = {
    ...sampleSession,
    id: "a1",
    projectId: "p1",
    rootThreadId: "t1",
    startedBy: { kind: "pm", id: "pm1" },
    workKey: "issue:7",
    purpose: "Fix issue 7",
  };
  const userAgent: Session = { ...agent, id: "a2", startedBy: { kind: "user" } };
  const pm: Session = { ...agent, id: "pm1", role: "pm" };
  const sessions = new Map([agent, userAgent, pm].map((s) => [s.id, s]));
  const lookup = {
    session: (id: string) => sessions.get(id),
    finalMessage: () => "All done: tests pass",
  };
  let seq = 0;
  const ev = (type: string, sessionId: string | null, payload: unknown): RawEventEnvelope => ({
    seq: ++seq,
    sessionId,
    type,
    payload,
    ts,
  });

  it("maps root turn completions, questions, failures and PRs of agent sessions", () => {
    const out = deriveNotices(
      [
        ev("agent.turn.completed", "a1", { type: "turn.completed", threadId: "t1", turnId: "u1" }),
        ev("agent.turn.completed", "a1", {
          type: "turn.completed",
          threadId: "child",
          turnId: "u2",
        }),
        ev("inbox.created", null, {
          item: { id: "q1", kind: "question", title: "Which DB?", sessionId: "a1" },
        }),
        ev("inbox.created", null, {
          item: {
            id: "f1",
            kind: "run_failed",
            title: "Run failed",
            body: "boom",
            sessionId: "a1",
          },
        }),
        ev("session.updated", "a1", {
          session: { ...agent, pr: { number: 5, url: "https://x/pr/5", state: "open" } },
        }),
        ev("agent.turn.completed", "pm1", { type: "turn.completed", threadId: "t1", turnId: "u3" }),
      ],
      lookup,
    );
    expect(out.map((d) => d.notice.type)).toEqual([
      "session.finished",
      "session.needs_input",
      "session.failed",
      "pr.opened",
    ]);
    expect(out.every((d) => d.wake)).toBe(true);
    const finished = out[0]?.notice;
    expect(finished?.type === "session.finished" && finished.data.summary).toBe(
      "All done: tests pass",
    );
    expect(out.map((d) => d.notice.id)).toEqual([
      "session.finished:a1:u1",
      "session.needs_input:q1",
      "session.failed:f1",
      "pr.opened:p1:5",
    ]);
  });

  it("records user-started work without waking the PM, and skipped automation runs with a wake", () => {
    const out = deriveNotices(
      [
        ev("agent.turn.completed", "a2", { type: "turn.completed", threadId: "t1", turnId: "u9" }),
        ev("automation_run.updated", null, {
          run: {
            id: "r1",
            automationId: "auto1",
            projectId: "p1",
            status: "skipped",
            skipReason: "overlap",
            workKey: "automation:security-audit",
            purpose: "Security audit",
            sessionId: null,
          },
        }),
      ],
      lookup,
    );
    expect(out.map((d) => [d.notice.type, d.wake])).toEqual([
      ["session.finished", false],
      ["automation.skipped", true],
    ]);
  });

  it("records a run skipped for an unsupported project without waking the PM", () => {
    const skipped = (id: string, skipReason: string) =>
      ev("automation_run.updated", null, {
        run: {
          id,
          automationId: "auto1",
          projectId: "p1",
          status: "skipped",
          skipReason,
          workKey: "automation:stale-pr",
          purpose: "Stale PR follow-up",
          sessionId: null,
        },
      });
    const out = deriveNotices(
      [
        skipped("r2", "unsupported_project"),
        skipped("r3", "quiet_hours"),
        skipped("r4", "daily_cap"),
      ],
      lookup,
    );
    expect(out.map((d) => [d.notice.id, d.wake])).toEqual([
      ["automation.skipped:r2", false],
      ["automation.skipped:r3", true],
      ["automation.skipped:r4", true],
    ]);
    const notice = out[0]?.notice;
    expect(notice?.type === "automation.skipped" && notice.data.reason).toBe("unsupported_project");
  });
});
