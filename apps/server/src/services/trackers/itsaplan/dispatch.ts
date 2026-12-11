import {
  type AgentEventOf,
  isFactoryMode,
  type Project,
  type RawEventEnvelope,
  type Settings,
  type StartSessionRequestInit,
  type UserInput,
} from "@codeden/contracts";
import { and, eq } from "drizzle-orm";
import type { Db } from "../../../db/client";
import { items } from "../../../db/schema";
import type { EventStore } from "../../../events/store";
import { errorMessage } from "../../errors";
import { finalAssistantMessage } from "../../orchestration/asks";
import type { OrchestrationRole } from "../../orchestration/role-sessions";
import type { TrackerStatusMoves } from "../status-moves";
import { ItsaplanRateLimitError } from "./client";
import { endedAnswer, milestones, type RunWork, requestSeen, runMarker, runWork } from "./progress";
import {
  agentProject,
  agentProjects,
  clearFailures,
  countFailure,
  failureWeight,
  GIVE_UP_AT,
  issueOf,
  issueProject,
  LOST_AFTER_MS,
  OPEN,
  type RunStatus,
  runRows,
  statusOf,
  updateRun,
  WORKING,
} from "./run-rows";
import type { ItsaplanClaimedRun } from "./runner";
import type { ItsaplanRunResult, ItsaplanTracker } from "./tracker";

const MARKER = /\(itsaplan run (\d+)\)/g;

/** Triggers that hand an issue over to be worked on. */
const WORK_TRIGGERS = new Set(["delegation", "status"]);

export interface ItsaplanDispatchDeps {
  db: Db;
  projects: () => Project[];
  settings: () => Settings;
  tracker: () => Pick<
    ItsaplanTracker,
    "finishRun" | "heartbeatRun" | "runEvents" | "runIssue" | "comment" | "issueUrl"
  >;
  sessions: { start(req: StartSessionRequestInit): Promise<unknown> };
  factory: {
    queueIssue(
      projectId: string,
      issue: { number: number; url: string; title: string; key: string; summary: string },
    ): Promise<unknown>;
  };
  statusMoves: Pick<TrackerStatusMoves, "move">;
  sendToRole(role: OrchestrationRole, projectId: string | null, input: UserInput): Promise<unknown>;
  /** Actor turns, once `start` subscribes: an answer that goes in a run's result. */
  events?: Pick<EventStore, "subscribe">;
  now?: () => number;
  log?: (message: string) => void;
}

/** Where a run goes: the project it is about (if any) and the actor that takes it. */
interface Route {
  project: Project | null;
  role: OrchestrationRole;
}

/**
 * Dispatch of claimed itsaplan runs to the mapped actor (FR-R2). A run about an issue goes to
 * the CodeDen project mapped to the issue's itsaplan project; one with no issue to the agent's
 * only project, else the default project's PM, else the orchestrator. By trigger:
 * - delegation / status on a leaf: a session (or the factory queue), and the issue is started;
 *   on a parent: the PM says it can't decompose yet (Decompose comes with PR D);
 * - mention: the actor answers in a comment and may act;
 * - anything else (schedule, manual, …): a request to the actor.
 * A request's (and a mention's) answer is the run's result. A run CodeDen can't place is finished
 * at once as failed, saying why. While a run is worked on, each tick keeps it leased and reports
 * its progress (FR-R3): the session's start, its PR and the PR's checks, then the result. One
 * whose work can't be found for `LOST_AFTER_MS` is finished as failed (CDEN-198).
 */
export class ItsaplanRunDispatch {
  private readonly inFlight = new Set<string>();
  /**
   * When itsaplan's rate limit ends, by base URL (one API key per itsaplan): until then no step
   * calls it for runs there, and each run is left as it is for after the wait (CDEN-234).
   */
  private readonly limitedUntil = new Map<string, number>();
  /** Runs held because no live project maps their agent, logged once each (CDEN-319). */
  private readonly held = new Set<string>();
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly deps: ItsaplanDispatchDeps) {}

  /** Subscribe to turn ends, and finish the answers whose turn ended while CodeDen was down. */
  start(): void {
    this.unsubscribe ??= this.deps.events?.subscribe((events) => this.onEvents(events)) ?? null;
    for (const run of runRows(this.deps.db, ["answering"])) {
      void this.once(run, "reporting", async () => {
        const result = endedAnswer(this.deps.db, run.runId);
        if (result) await this.finish(run, result);
      });
    }
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** Take every open run one step on and report the ones worked on; resolves when all tried. */
  async tick(): Promise<void> {
    await Promise.all([
      ...runRows(this.deps.db, OPEN).map((run) =>
        this.once(run, "dispatching", () => this.dispatch(run)),
      ),
      ...runRows(this.deps.db, WORKING).map((run) =>
        this.once(run, "reporting", () => this.report(run)),
      ),
    ]);
  }

  /** An actor's turn ended: the runs it answered (by marker) are finished with its answer. */
  onEvents(events: RawEventEnvelope[]): void {
    for (const e of events) {
      if (!e.sessionId || !isTurnEnd(e.type)) continue;
      const { turnId } = e.payload as AgentEventOf<"turn.completed">;
      const ids = this.answeredRuns(e.sessionId, turnId);
      if (ids.length === 0) continue;
      const answer =
        finalAssistantMessage(this.deps.db, e.sessionId, turnId) ??
        "(The actor finished without an answer.)";
      const ok = e.type === "agent.turn.completed";
      for (const run of runRows(this.deps.db, ["answering"]).filter((r) => ids.includes(r.runId))) {
        const result = ok ? { status: "success" as const, output: answer } : failed(answer);
        void this.once(run, "reporting", () => this.finish(run, result));
      }
    }
  }

  /** One step on `run` at a time; a failed one is left for the next tick. */
  private async once(run: ItsaplanClaimedRun, what: string, step: () => Promise<void>) {
    const key = keyOf(run);
    if (this.inFlight.has(key)) return;
    if (this.limited(run)) return;
    this.inFlight.add(key);
    try {
      await step();
      if (run.failures > 0) clearFailures(this.deps.db, run);
    } catch (error) {
      if (error instanceof ItsaplanRateLimitError) {
        // Keep the later reset: a step in flight can bring back a shorter one after a longer.
        const until = Math.max(this.limitedUntil.get(run.baseUrl) ?? 0, error.resetAt);
        this.limitedUntil.set(run.baseUrl, until);
      }
      // Left at its last step: the next tick does the rest (never a step done already).
      await this.failed(run, `${what} it failed: ${errorMessage(error)}`, failureWeight(error));
    } finally {
      this.inFlight.delete(key);
    }
  }

  /**
   * A step failed: counted on the row, by `weight`. At `GIVE_UP_AT` in a row the run is given up,
   * so a step that fails for good stops costing a request per tick (CDEN-181); itsaplan is told
   * once. A transient itsaplan failure counts little, so an outage gives up nothing (CDEN-201).
   */
  private async failed(run: ItsaplanClaimedRun, reason: string, weight: number): Promise<void> {
    this.deps.log?.(`itsaplan: run ${run.runId}: ${reason}`);
    const failures = countFailure(this.deps.db, run, reason, weight);
    if (failures < GIVE_UP_AT) return;
    const why = `CodeDen gave up on this run: its next step kept failing. Last: ${reason}`;
    updateRun(this.deps.db, run, { status: "given_up", lastError: why });
    this.deps.log?.(`itsaplan: run ${run.runId}: ${why}`);
    // Told once, best effort (not during a rate limit): else the given-up row and the log say why.
    const project = agentProject(this.deps.projects(), run);
    if (!project || this.limited(run)) return;
    await this.deps
      .tracker()
      .finishRun(project, run.runId, { attempt: run.attempts, ...failed(why) })
      .catch((error) => this.deps.log?.(`itsaplan: run ${run.runId}: ${errorMessage(error)}`));
  }

  /**
   * A worked-on run's progress (FR-R3): new events, then the result once the work ended, else a
   * heartbeat so itsaplan keeps it leased. A run someone stopped in itsaplan is reported no more.
   */
  private async report(run: ItsaplanClaimedRun): Promise<void> {
    const project = agentProject(this.deps.projects(), run);
    if (!project) return this.hold(run);
    this.held.delete(keyOf(run));
    const tracker = this.deps.tracker();
    const workProject =
      run.status === "dispatched" ? issueProject(this.deps.projects(), run) : undefined;
    const work = workProject ? runWork(this.deps.db, run, workProject.id) : null;
    // An answer whose turn ended unseen (a restart) or whose report failed: reported now.
    const answer = run.status === "answering" ? endedAnswer(this.deps.db, run.runId) : null;
    if (answer) return this.finish(run, answer);
    const events = run.traceEvents ? milestones(work).slice(run.eventOffset) : [];
    if (events.length > 0) {
      const ack = await tracker.runEvents(project, run.runId, {
        attempt: run.attempts,
        offset: run.eventOffset,
        events,
      });
      if (ack.canceled) return this.setStatus(run, "canceled");
      updateRun(this.deps.db, run, { eventOffset: ack.nextOffset });
    }
    if (work?.result) return this.finish(run, work.result);
    const lost = this.lostWork(run, work);
    if (lost) return this.finish(run, failed(lost));
    const { canceled } = await tracker.heartbeatRun(project, run.runId, run.attempts);
    if (canceled) this.setStatus(run, "canceled");
  }

  /**
   * Why a worked-on run's work is lost: none was found (no session or factory item for its issue,
   * no turn or queued message carrying its request) and its row has not changed for
   * `LOST_AFTER_MS`. Null while the work exists or may still appear. A lost request is not sent
   * again: its message may have been removed from the queue on purpose, and itsaplan can run it
   * again.
   */
  private lostWork(run: ItsaplanClaimedRun, work: RunWork | null): string | null {
    const age = (this.deps.now?.() ?? Date.now()) - Date.parse(run.updatedAt);
    if (age < LOST_AFTER_MS) return null;
    const minutes = Math.round(age / 60_000);
    if (run.status === "answering") {
      if (requestSeen(this.deps.db, run.runId)) return null;
      return `CodeDen lost this run's request: no turn or queued message has carried it for ${minutes} minutes (CodeDen stopped before sending it, or the message was removed), so no answer will come. Run it again.`;
    }
    if (work) return null;
    const what = run.issueIdentifier ?? "its issue";
    return `CodeDen lost the work on this run: no session or factory item for ${what} has existed for ${minutes} minutes (it was removed, or the project is no longer mapped). Run it again.`;
  }

  private async dispatch(run: ItsaplanClaimedRun): Promise<void> {
    const mapped = agentProjects(this.deps.projects(), run);
    if (mapped.length === 0) return this.hold(run);
    this.held.delete(keyOf(run));
    const route = this.route(run, mapped);
    if (typeof route === "string") return this.unplaced(run, route);
    const issue = run.issueIdentifier ? issueOf(run.issueIdentifier) : null;
    if (!route.project || !issue) return this.request(run, route, null);
    const project = route.project;
    const ref = { number: issue.number, key: issue.identifier };
    if (run.trigger === "mention") return this.request(run, route, ref.key, MENTION);
    if (!WORK_TRIGGERS.has(run.trigger)) return this.request(run, route, ref.key);

    const epicReply = epicReplyFor(ref.key);
    if (run.status === "replied") return this.finish(run, { status: "success", output: epicReply });
    if (run.status === "pending") await this.handOver(run, project, ref, epicReply);
    // `replied` now if it was an epic; else handed over, so only the move is left.
    if (statusOf(this.deps.db, run) === "replied") {
      return this.finish(run, { status: "success", output: epicReply });
    }
    await this.deps.statusMoves.move(project, ref, "started", {
      onlyFrom: ["backlog", "unstarted"],
    });
    this.setStatus(run, "dispatched");
  }

  /**
   * No live project maps the run's agent (its project was archived, or unmapped): the run is held
   * as it is, on purpose (CDEN-319). It is neither reported nor given up: by CDEN-203 an archived
   * project sends itsaplan nothing, so it can't be told, and a run given up here would stay given
   * up when the project comes back (a re-claimed run resumes only if its work exists, so a pending
   * one never would). itsaplan sees it stuck by itself: no heartbeat comes, so its lease runs out
   * and it is handed out again, to CodeDen once the agent is mapped again. Then the row goes on
   * where it stopped: a pending run is dispatched, a worked-on one reported, or finished as lost
   * if its work is gone (`LOST_AFTER_MS` counts the time held). Logged once per run.
   */
  private hold(run: ItsaplanClaimedRun): void {
    const key = keyOf(run);
    if (this.held.has(key)) return;
    this.held.add(key);
    this.deps.log?.(
      `itsaplan: run ${run.runId} (${run.status}) is held: no live CodeDen project maps its agent (archived or unmapped). It goes on once one does.`,
    );
  }

  /**
   * A run CodeDen can't place. Before its hand-over that is its result, as failed. After it, its
   * project was unmapped between ticks (CDEN-183) while its work is done or under way, so it is
   * not failed: an epic's reply is reported; a handed run skips the move to started (which needs
   * the mapping) and is worked on, kept leased and finished by its work, or reported lost.
   */
  private async unplaced(run: ItsaplanClaimedRun, why: string): Promise<void> {
    if (run.status === "replied" && run.issueIdentifier) {
      return this.finish(run, { status: "success", output: epicReplyFor(run.issueIdentifier) });
    }
    if (run.status === "handed") {
      this.deps.log?.(`itsaplan: run ${run.runId}: not moved to started: ${why}`);
      return this.setStatus(run, "dispatched");
    }
    return this.finish(run, failed(why));
  }

  /** The one side effect of a delegated issue: the epic reply, or a session / factory item. */
  private async handOver(
    run: ItsaplanClaimedRun,
    project: Project,
    ref: { number: number; key: string },
    epicReply: string,
  ): Promise<void> {
    const found = await this.deps.tracker().runIssue(project, ref.number);
    if (found.parent) {
      await this.deps.tracker().comment(project, ref, epicReply);
      this.setStatus(run, "replied");
      return;
    }
    const url = this.deps.tracker().issueUrl(project, ref);
    if (isFactoryMode(project.autonomyMode)) {
      await this.deps.factory.queueIssue(project.id, {
        ...ref,
        url,
        title: found.title,
        summary: found.description,
      });
    } else {
      await this.deps.sessions.start({
        projectId: project.id,
        role: "agent",
        title: `${ref.key}: ${found.title}`.slice(0, 200),
        issue: { number: ref.number, key: ref.key, url, title: found.title, tracker: "itsaplan" },
        input: { ...framed(run), from: "codeden" },
      });
    }
    this.setStatus(run, "handed");
  }

  /**
   * The issue's project decides; with no issue, the agent's only project, else the default
   * project's PM, else the orchestrator. A string is why the run can't be placed.
   */
  private route(run: ItsaplanClaimedRun, agentProjects: Project[]): Route | string {
    const actor = (project: Project): Route => ({
      project,
      role: project.tracker?.kind === "itsaplan" ? project.tracker.identity.actsAs : "pm",
    });
    if (run.issueIdentifier) {
      const key = issueOf(run.issueIdentifier)?.projectKey ?? run.issueIdentifier;
      const project = agentProjects.find(
        (p) => p.tracker?.kind === "itsaplan" && p.tracker.projectKey === key,
      );
      return project
        ? actor(project)
        : `No CodeDen project is mapped to the itsaplan project ${key}, so CodeDen can't work on ${run.issueIdentifier}. Map a CodeDen project to ${key} in its settings.`;
    }
    const only = agentProjects.length === 1 ? agentProjects[0] : undefined;
    if (only) return actor(only);
    const defaultId = this.deps.settings().integrations.itsaplan.defaultProjectId;
    const fallback = agentProjects.find((p) => p.id === defaultId);
    if (fallback) return { project: fallback, role: "pm" };
    return { project: null, role: "orchestrator" };
  }

  /** Hand the run to the actor as a request; with no issue, its answer is the run's result. */
  private async request(
    run: ItsaplanClaimedRun,
    route: Route,
    issueKey: string | null,
    ask = REQUEST,
  ): Promise<void> {
    const { text } = framed(run);
    const answer = `Your final message of this turn is reported as the run's result ${runMarker(run.runId)}.`;
    const tail = issueKey ? `${ask(issueKey)} ${answer}` : `No issue is attached. ${answer}`;
    const projectId = route.role === "pm" ? (route.project?.id ?? null) : null;
    // Answering before the message is sent: a fast turn must find the run waiting.
    this.setStatus(run, "answering");
    try {
      await this.deps.sendToRole(route.role, projectId, {
        text: `${text}\n\n${tail}`,
        attachments: [],
        from: "codeden",
      });
    } catch (error) {
      this.setStatus(run, "pending");
      throw error;
    }
  }

  /** Report the run's result; a failed report is tried again on the next tick. */
  private async finish(run: ItsaplanClaimedRun, result: ItsaplanRunResult): Promise<void> {
    const project = agentProject(this.deps.projects(), run);
    if (!project) return this.hold(run);
    await this.deps.tracker().finishRun(project, run.runId, { attempt: run.attempts, ...result });
    this.setStatus(run, "finished");
  }

  /** Run ids whose marker is in the turn's user messages. */
  private answeredRuns(sessionId: string, turnId: string): number[] {
    const rows = this.deps.db
      .select()
      .from(items)
      .where(
        and(
          eq(items.sessionId, sessionId),
          eq(items.turnId, turnId),
          eq(items.kind, "user_message"),
        ),
      )
      .all();
    return rows.flatMap((row) =>
      row.data.kind === "user_message"
        ? [...row.data.input.text.matchAll(MARKER)].map((m) => Number(m[1]))
        : [],
    );
  }

  /** Whether itsaplan's rate limit for the run's key is still in force. */
  private limited(run: ItsaplanClaimedRun): boolean {
    return (this.limitedUntil.get(run.baseUrl) ?? 0) > (this.deps.now?.() ?? Date.now());
  }

  private setStatus(run: ItsaplanClaimedRun, status: RunStatus): void {
    updateRun(this.deps.db, run, { status });
  }
}

const REQUEST = (key: string) =>
  `This run is about ${key}: answer there with comment_on_issue when there is something to say.`;
const MENTION = (key: string) =>
  `You were mentioned on ${key}: answer in a comment on it (comment_on_issue; as the orchestrator, have the project's PM post it), and act on it if it asks for work.`;

const epicReplyFor = (key: string) =>
  `${key} has subtasks, so it is an epic. CodeDen can't decompose an epic yet: delegate its subtasks one by one instead.`;

/** The run's instructions and task, as itsaplan framed them, for the actor's message. */
function keyOf(run: ItsaplanClaimedRun): string {
  return `${run.baseUrl}#${run.runId}`;
}

function framed(run: ItsaplanClaimedRun): { text: string } {
  const head = `itsaplan run ${run.runId} (${run.trigger}${run.issueIdentifier ? `, ${run.issueIdentifier}` : ""})`;
  return {
    text: [head, "", "Instructions:", run.systemPrompt, "", "Task:", run.prompt].join("\n"),
  };
}

function failed(error: string): ItsaplanRunResult {
  return { status: "failed", error };
}

function isTurnEnd(type: string): boolean {
  return (
    type === "agent.turn.completed" ||
    type === "agent.turn.failed" ||
    type === "agent.turn.interrupted"
  );
}
