import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  defaultSettings,
  type Project,
  type RawEventEnvelope,
  type Settings,
  type StartSessionRequestInit,
  type UserInput,
} from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { items, itsaplanRuns } from "../src/db/schema";
import { MemorySecretStore } from "../src/services/secrets";
import { ItsaplanRateLimitError } from "../src/services/trackers/itsaplan/client";
import { ItsaplanRunDispatch } from "../src/services/trackers/itsaplan/dispatch";
import { ItsaplanRunner } from "../src/services/trackers/itsaplan/runner";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanProject } from "./fakes/itsaplan";
import { removeTree } from "./support/remove-tree";

/**
 * CDEN-58 (FR-R2): claimed runs go to the mapped actor by trigger. Real tracker against the fake
 * itsaplan (comments, status, run results); sessions, factory and actors are recorded.
 */

let dir: string;
let database: Database;
let fake: FakeItsaplan;
let tracker: ItsaplanTracker;
let projects: Project[];
let settings: Settings;
let starts: StartSessionRequestInit[];
let queued: Array<{ projectId: string; key: string; title: string }>;
let sent: Array<{ role: string; projectId: string | null; text: string }>;
let runner: ItsaplanRunner;
let dispatch: ItsaplanRunDispatch;
/** How many of the next calls of each later step throw, as a 5xx from itsaplan would. */
let failNext: { move: number; finishRun: number };
/** The next calls of `finishRun` answer 429, one per entry, with that reset time. */
let limitResets: number[];
/** The dispatcher's clock, when a test sets it. */
let clock: number | undefined;

/** A dispatcher over the test's database; a new one is CodeDen after a restart. */
function makeDispatch(): ItsaplanRunDispatch {
  const failing = (step: keyof typeof failNext) => {
    if (failNext[step] > 0) {
      failNext[step]--;
      throw new Error(`itsaplan answered 503 (${step})`);
    }
  };
  return new ItsaplanRunDispatch({
    db: database.db,
    projects: () => projects,
    settings: () => settings,
    tracker: () => ({
      runIssue: (project, number) => tracker.runIssue(project, number),
      comment: (project, ref, body) => tracker.comment(project, ref, body),
      issueUrl: (project, ref) => tracker.issueUrl(project, ref),
      heartbeatRun: (project, runId, attempt) => tracker.heartbeatRun(project, runId, attempt),
      runEvents: (project, runId, body) => tracker.runEvents(project, runId, body),
      finishRun: async (project, runId, result) => {
        const resetAt = limitResets.shift();
        if (resetAt !== undefined) throw new ItsaplanRateLimitError(resetAt);
        failing("finishRun");
        return tracker.finishRun(project, runId, result);
      },
    }),
    sessions: {
      start: async (req) => {
        starts.push(req);
        return { status: "started", sessionId: "s-1" };
      },
    },
    factory: {
      queueIssue: async (projectId, issue) => {
        queued.push({ projectId, key: issue.key, title: issue.title });
      },
    },
    // The real move: the tracker's status write, as `TrackerStatusMoves.move` makes it.
    statusMoves: {
      move: async (project, ref, status, opts) => {
        failing("move");
        return (await tracker.setStatus(project, ref, status, opts)) ? "moved" : "unchanged";
      },
    },
    sendToRole: async (role, projectId, input: UserInput) => {
      sent.push({ role, projectId, text: input.text });
    },
    now: () => clock ?? Date.now(),
  });
}

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "codeden-itsaplan-dispatch-"));
  database = openDatabase(join(dir, "codeden.db"));
  fake = new FakeItsaplan();
  const secrets = new MemorySecretStore();
  await secrets.set("itsaplan.token", fake.key);
  tracker = new ItsaplanTracker({
    secrets,
    savedBaseUrl: () => FAKE_ITSAPLAN_URL,
    fetch: fake.fetch,
  });
  projects = [{ ...itsaplanProject(fake), archivedAt: null, autonomyMode: "manual" } as Project];
  settings = defaultSettings();
  starts = [];
  queued = [];
  sent = [];
  runner = new ItsaplanRunner({
    db: database.db,
    projects: () => projects,
    trackers: new TrackerRegistry([tracker]),
    claim: (project) => tracker.claimRun(project),
    enabled: () => true,
  });
  failNext = { move: 0, finishRun: 0 };
  limitResets = [];
  clock = undefined;
  dispatch = makeDispatch();
});

afterEach(async () => {
  database.close();
  await removeTree(dir);
});

/** Queue `run` in itsaplan, claim it, dispatch it. */
async function claimAndDispatch(run: Record<string, unknown>): Promise<void> {
  fake.queueRun({ prompt: "Do the thing", systemPrompt: "You are run by itsaplan", ...run });
  const project = projects[0];
  if (!project) throw new Error("no project");
  await runner.claimFor(project);
  await dispatch.tick();
}

const status = (runId: number) =>
  database.db
    .select()
    .from(itsaplanRuns)
    .all()
    .find((r) => r.runId === runId)?.status;
const columnState = (issueId: number) =>
  fake.project.columns.find((c) => c.id === fake.byNumber(issueId)?.columnId)?.stateType;
const comments = (issueId: number) =>
  fake.entries.filter((e) => e.issueId === issueId && e.kind === "comment");

describe("ItsaplanRunDispatch", () => {
  it("starts a session on a delegated leaf with the run's prompt, and moves the issue to started", async () => {
    const issue = fake.addIssue({ title: "Fix the login" });
    const key = `${fake.projectKey}-${issue.sequenceNumber}`;
    await claimAndDispatch({ id: 7, trigger: "delegation", issueIdentifier: key });

    expect(starts).toHaveLength(1);
    const start = starts[0];
    expect(start?.issue).toMatchObject({ number: issue.sequenceNumber, key, tracker: "itsaplan" });
    expect(start?.input?.text).toContain("You are run by itsaplan");
    expect(start?.input?.text).toContain("Do the thing");
    expect(columnState(issue.sequenceNumber)).toBe("started");
    expect(status(7)).toBe("dispatched");
    expect(fake.runResults).toEqual([]);
  });

  it("queues a status-triggered leaf in the factory when the project runs one", async () => {
    projects = [{ ...projects[0], autonomyMode: "software_factory" } as Project];
    const issue = fake.addIssue({ title: "Add export" });
    const key = `${fake.projectKey}-${issue.sequenceNumber}`;
    await claimAndDispatch({ id: 8, trigger: "status", issueIdentifier: key });

    expect(queued).toEqual([{ projectId: projects[0]?.id, key, title: "Add export" }]);
    expect(starts).toEqual([]);
    expect(columnState(issue.sequenceNumber)).toBe("started");
  });

  it("answers a delegated parent that it can't decompose yet, and decomposes nothing", async () => {
    const parent = fake.addIssue({ title: "Epic" });
    const child = fake.addIssue({ title: "Part" });
    fake.touch(child.id, (i) => {
      i.parentId = parent.id;
    });
    const key = `${fake.projectKey}-${parent.sequenceNumber}`;
    await claimAndDispatch({ id: 9, trigger: "delegation", issueIdentifier: key });

    expect(starts).toEqual([]);
    expect(queued).toEqual([]);
    expect(sent).toEqual([]);
    const said = comments(parent.id);
    expect(said.at(-1)?.body).toContain("can't decompose");
    expect(fake.runResults).toEqual([expect.objectContaining({ runId: 9, status: "success" })]);
    expect(String(fake.runResults[0]?.output)).toContain("can't decompose an epic yet");
    expect(columnState(parent.sequenceNumber)).toBe("backlog");
  });

  it("hands a mention to the project's PM to answer in a comment", async () => {
    const issue = fake.addIssue({ title: "Question" });
    const key = `${fake.projectKey}-${issue.sequenceNumber}`;
    await claimAndDispatch({ id: 10, trigger: "mention", issueIdentifier: key });

    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ role: "pm", projectId: projects[0]?.id });
    expect(sent[0]?.text).toContain("answer in a comment");
    expect(sent[0]?.text).toContain("You are run by itsaplan");
    expect(sent[0]?.text).toContain("Do the thing");
    expect(sent[0]?.text).toContain("(itsaplan run 10)");
    expect(starts).toEqual([]);
    expect(status(10)).toBe("answering");
  });

  it("routes by the issue's project key to the orchestrator when the project maps it", async () => {
    const base = projects[0] as Project & { tracker: { kind: "itsaplan" } };
    projects = [
      {
        ...base,
        tracker: {
          ...base.tracker,
          identity: { ...base.tracker.identity, actsAs: "orchestrator" },
        },
      } as Project,
    ];
    const issue = fake.addIssue({ title: "Plan" });
    await claimAndDispatch({
      id: 11,
      trigger: "manual",
      issueIdentifier: `${fake.projectKey}-${issue.sequenceNumber}`,
    });
    expect(sent).toEqual([expect.objectContaining({ role: "orchestrator", projectId: null })]);
  });

  it("finishes a run for an unmapped itsaplan project at once, as failed", async () => {
    await claimAndDispatch({ id: 12, trigger: "delegation", issueIdentifier: "OTHER-3" });

    expect(starts).toEqual([]);
    expect(sent).toEqual([]);
    expect(fake.runResults).toHaveLength(1);
    const result = fake.runResults[0];
    expect(result).toMatchObject({ runId: 12, status: "failed" });
    expect(String(result?.error)).toContain("OTHER");
    expect(String(result?.error)).toContain("No CodeDen project is mapped");
    expect(status(12)).toBe("finished");
  });

  it("hands a schedule run with no issue to the PM and reports its answer as the result", async () => {
    await claimAndDispatch({ id: 13, trigger: "schedule", issueId: null, issueIdentifier: null });

    expect(sent).toHaveLength(1);
    expect(sent[0]?.role).toBe("pm");
    expect(status(13)).toBe("answering");

    // The PM's turn that carries the run's marker ends with its answer.
    const at = new Date().toISOString();
    const row = (id: string, position: number, data: unknown) => ({
      sessionId: "pm-1",
      id,
      threadId: "t",
      turnId: "turn-1",
      position,
      kind: (data as { kind: string }).kind,
      status: "completed",
      data: data as never,
      createdAt: at,
      updatedAt: at,
    });
    database.db
      .insert(items)
      .values([
        row("u", 1, { kind: "user_message", input: { text: sent[0]?.text, attachments: [] } }),
        row("a", 2, { kind: "assistant_message", text: "All quiet: 3 issues open." }),
      ])
      .run();
    dispatch.onEvents([
      { type: "agent.turn.completed", sessionId: "pm-1", payload: { turnId: "turn-1" } },
    ] as unknown as RawEventEnvelope[]);
    await waitFor(() => fake.runResults.length > 0);

    expect(fake.runResults).toEqual([
      expect.objectContaining({
        runId: 13,
        status: "success",
        output: "All quiet: 3 issues open.",
      }),
    ]);
    expect(status(13)).toBe("finished");
  });

  describe("when a later step fails (CDEN-172)", () => {
    it("starts one session when the move to started fails, and moves it on a later tick", async () => {
      failNext.move = 1;
      const issue = fake.addIssue({ title: "Fix the login" });
      await claimAndDispatch({
        id: 20,
        trigger: "delegation",
        issueIdentifier: `${fake.projectKey}-${issue.sequenceNumber}`,
      });
      expect(starts).toHaveLength(1);
      expect(status(20)).toBe("handed");
      expect(columnState(issue.sequenceNumber)).toBe("backlog");

      // A restart in between: the step is read back from the run's row.
      dispatch = makeDispatch();
      await dispatch.tick();
      await dispatch.tick();
      expect(starts).toHaveLength(1);
      expect(columnState(issue.sequenceNumber)).toBe("started");
      expect(status(20)).toBe("dispatched");
    });

    it("queues one factory item when the move to started fails", async () => {
      failNext.move = 2;
      projects = [{ ...projects[0], autonomyMode: "software_factory" } as Project];
      const issue = fake.addIssue({ title: "Add export" });
      await claimAndDispatch({
        id: 21,
        trigger: "status",
        issueIdentifier: `${fake.projectKey}-${issue.sequenceNumber}`,
      });
      await dispatch.tick();
      expect(status(21)).toBe("handed");
      await dispatch.tick();
      expect(queued).toHaveLength(1);
      expect(columnState(issue.sequenceNumber)).toBe("started");
      expect(status(21)).toBe("dispatched");
    });

    it("posts one epic reply when reporting the result fails, and reports it later", async () => {
      failNext.finishRun = 1;
      const parent = fake.addIssue({ title: "Epic" });
      const child = fake.addIssue({ title: "Part" });
      fake.touch(child.id, (i) => {
        i.parentId = parent.id;
      });
      await claimAndDispatch({
        id: 22,
        trigger: "delegation",
        issueIdentifier: `${fake.projectKey}-${parent.sequenceNumber}`,
      });
      expect(status(22)).toBe("replied");
      expect(fake.runResults).toEqual([]);

      dispatch = makeDispatch();
      await dispatch.tick();
      await dispatch.tick();
      expect(comments(parent.id)).toHaveLength(1);
      expect(fake.runResults).toEqual([expect.objectContaining({ runId: 22, status: "success" })]);
      expect(status(22)).toBe("finished");
    });

    describe("when the project is unmapped after the hand-over (CDEN-183)", () => {
      /** The agent still serves the project, but it is mapped to another itsaplan project now. */
      const remap = () => {
        const base = projects[0] as Project & { tracker: { kind: "itsaplan" } };
        projects = [{ ...base, tracker: { ...base.tracker, projectKey: "OTHER" } } as Project];
      };

      it("does not fail a handed run, and reports it as worked on", async () => {
        failNext.move = 1;
        const issue = fake.addIssue({ title: "Fix the login" });
        await claimAndDispatch({
          id: 24,
          trigger: "delegation",
          issueIdentifier: `${fake.projectKey}-${issue.sequenceNumber}`,
        });
        expect(status(24)).toBe("handed");

        remap();
        await dispatch.tick();
        expect(fake.runResults).toEqual([]);
        expect(status(24)).toBe("dispatched");
        expect(starts).toHaveLength(1);
        // The move needs the mapping: it is skipped, not tried against another project.
        expect(columnState(issue.sequenceNumber)).toBe("backlog");
      });

      it("reports a replied epic's answer, not a mapping failure", async () => {
        failNext.finishRun = 1;
        const parent = fake.addIssue({ title: "Epic" });
        const child = fake.addIssue({ title: "Part" });
        fake.touch(child.id, (i) => {
          i.parentId = parent.id;
        });
        await claimAndDispatch({
          id: 25,
          trigger: "delegation",
          issueIdentifier: `${fake.projectKey}-${parent.sequenceNumber}`,
        });
        expect(status(25)).toBe("replied");

        remap();
        await dispatch.tick();
        expect(fake.runResults).toEqual([
          expect.objectContaining({ runId: 25, status: "success" }),
        ]);
        expect(String(fake.runResults[0]?.output)).toContain("can't decompose an epic yet");
        expect(comments(parent.id)).toHaveLength(1);
        expect(status(25)).toBe("finished");
      });
    });

    it("reports an unmapped project's failure later, with nothing else done", async () => {
      failNext.finishRun = 1;
      await claimAndDispatch({ id: 23, trigger: "delegation", issueIdentifier: "OTHER-3" });
      expect(status(23)).toBe("pending");
      await dispatch.tick();
      expect(fake.runResults).toEqual([expect.objectContaining({ runId: 23, status: "failed" })]);
      expect(starts).toEqual([]);
      expect(sent).toEqual([]);
    });
  });

  it("keeps the later reset when a shorter 429 lands after a longer one (CDEN-265)", async () => {
    clock = 1_000_000;
    const start = clock;
    limitResets = [start + 20 * 60_000, start + 60_000];
    const project = projects[0];
    if (!project) throw new Error("no project");
    // Two unmapped runs report their failure in one tick: both get a 429, the longer one first.
    fake.queueRun({ prompt: "Do it", id: 24, trigger: "delegation", issueIdentifier: "OTHER-4" });
    fake.queueRun({ prompt: "Do it", id: 25, trigger: "delegation", issueIdentifier: "OTHER-5" });
    await runner.claimFor(project);
    await runner.claimFor(project);
    await dispatch.tick();
    expect(limitResets).toEqual([]);

    // Past the 60 s reset, inside the 20-minute one: itsaplan is not called.
    clock = start + 2 * 60_000;
    await dispatch.tick();
    expect(fake.runResults).toEqual([]);

    clock = start + 20 * 60_000 + 1000;
    await dispatch.tick();
    expect(fake.runResults.map((r) => r.runId).sort()).toEqual([24, 25]);
  });

  describe("a run with no issue", () => {
    beforeEach(() => {
      projects.push({ ...projects[0], id: "p-two", name: "Two" } as Project);
    });

    it("goes to the orchestrator when the agent serves several projects", async () => {
      await claimAndDispatch({ id: 14, trigger: "manual", issueId: null, issueIdentifier: null });
      expect(sent).toEqual([expect.objectContaining({ role: "orchestrator", projectId: null })]);
    });

    it("goes to the default project's PM when the itsaplan integration sets one", async () => {
      settings = {
        ...settings,
        integrations: { itsaplan: { baseUrl: FAKE_ITSAPLAN_URL, defaultProjectId: "p-two" } },
      };
      await claimAndDispatch({ id: 15, trigger: "manual", issueId: null, issueIdentifier: null });
      expect(sent).toEqual([expect.objectContaining({ role: "pm", projectId: "p-two" })]);
    });

    it("goes to the only project's actor when the agent serves one", async () => {
      projects.pop();
      await claimAndDispatch({ id: 16, trigger: "manual", issueId: null, issueIdentifier: null });
      expect(sent).toEqual([expect.objectContaining({ role: "pm", projectId: projects[0]?.id })]);
    });
  });
});

async function waitFor(done: () => boolean): Promise<void> {
  for (let i = 0; i < 100 && !done(); i++) await new Promise((r) => setImmediate(r));
}
