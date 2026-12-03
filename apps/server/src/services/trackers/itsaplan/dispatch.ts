import {
  type AgentEventOf,
  isFactoryMode,
  type Project,
  type RawEventEnvelope,
  type Settings,
  type StartSessionRequestInit,
  type UserInput,
} from "@codeden/contracts";
import { and, asc, eq, inArray } from "drizzle-orm";
import type { Db } from "../../../db/client";
import { items, itsaplanRuns } from "../../../db/schema";
import type { EventStore } from "../../../events/store";
import { errorMessage } from "../../errors";
import { finalAssistantMessage } from "../../orchestration/asks";
import type { OrchestrationRole } from "../../orchestration/role-sessions";
import type { TrackerStatusMoves } from "../status-moves";
import { endedAnswer, milestones, runMarker, runWork } from "./progress";
import type { ItsaplanClaimedRun } from "./runner";
import type { ItsaplanRunResult, ItsaplanTracker } from "./tracker";

/**
 * What happened to a claimed run (`itsaplan_runs.status`), recorded after each step so a step
 * that fails later never redoes an earlier one (CDEN-172): `pending` until dispatched; `handed`
 * once a session or the factory has its issue (the move to started still to do); `replied` once
 * an epic got its "can't decompose" comment (the result still to report); `dispatched` once
 * a session or the factory works on its issue; `answering` while an actor works on a request whose
 * answer is the run's result; `finished` once its result was reported; `canceled` once someone
 * stopped it in itsaplan.
 */
type RunStatus =
  | "pending"
  | "handed"
  | "replied"
  | "dispatched"
  | "answering"
  | "finished"
  | "canceled";

/** Runs with a step still to do on the next tick. */
const OPEN: RunStatus[] = ["pending", "handed", "replied"];
/** Runs being worked on: kept leased and reported on each tick (CDEN-59). */
const WORKING: RunStatus[] = ["dispatched", "answering"];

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
 * its progress (FR-R3): the session's start, its PR and the PR's checks, then the result.
 */
export class ItsaplanRunDispatch {
  private readonly inFlight = new Set<string>();
  private unsubscribe: (() => void) | null = null;

  constructor(private readonly deps: ItsaplanDispatchDeps) {}

  /** Subscribe to turn ends, and finish the answers whose turn ended while CodeDen was down. */
  start(): void {
    this.unsubscribe ??= this.deps.events?.subscribe((events) => this.onEvents(events)) ?? null;
    for (const run of this.rows(["answering"])) {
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
      ...this.rows(OPEN).map((run) => this.once(run, "dispatching", () => this.dispatch(run))),
      ...this.rows(WORKING).map((run) => this.once(run, "reporting", () => this.report(run))),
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
      for (const run of this.rows(["answering"]).filter((r) => ids.includes(r.runId))) {
        const result = ok ? { status: "success" as const, output: answer } : failed(answer);
        void this.once(run, "reporting", () => this.finish(run, result));
      }
    }
  }

  /** One step on `run` at a time; a failed one is left for the next tick. */
  private async once(run: ItsaplanClaimedRun, what: string, step: () => Promise<void>) {
    const key = `${run.baseUrl}#${run.runId}`;
    if (this.inFlight.has(key)) return;
    this.inFlight.add(key);
    try {
      await step();
    } catch (error) {
      // Left at its last step: the next tick does the rest (never a step done already).
      this.deps.log?.(`itsaplan: ${what} run ${run.runId} failed: ${errorMessage(error)}`);
    } finally {
      this.inFlight.delete(key);
    }
  }

  /**
   * A worked-on run's progress (FR-R3): new events, then the result once the work ended, else a
   * heartbeat so itsaplan keeps it leased. A run someone stopped in itsaplan is reported no more.
   */
  private async report(run: ItsaplanClaimedRun): Promise<void> {
    const project = this.agentProject(run);
    if (!project) return;
    const tracker = this.deps.tracker();
    const issueProject = run.status === "dispatched" ? this.issueProject(run) : undefined;
    const work = issueProject ? runWork(this.deps.db, run, issueProject.id) : null;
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
      this.update(run, { eventOffset: ack.nextOffset });
    }
    if (work?.result) return this.finish(run, work.result);
    const { canceled } = await tracker.heartbeatRun(project, run.runId, run.attempts);
    if (canceled) this.setStatus(run, "canceled");
  }

  private async dispatch(run: ItsaplanClaimedRun): Promise<void> {
    const agentProjects = this.deps
      .projects()
      .filter(
        (p) =>
          p.archivedAt === null &&
          p.tracker?.kind === "itsaplan" &&
          p.tracker.baseUrl === run.baseUrl &&
          p.tracker.identity.itsaplanUserId === run.agentUserId,
      );
    // No project maps this agent any more: nothing can report for it until one does.
    if (agentProjects.length === 0) return;
    const route = this.route(run, agentProjects);
    if (typeof route === "string") return this.finish(run, failed(route));
    const issue = run.issueIdentifier ? issueOf(run.issueIdentifier) : null;
    if (!route.project || !issue) return this.request(run, route, null);
    const project = route.project;
    const ref = { number: issue.number, key: issue.identifier };
    if (run.trigger === "mention") return this.request(run, route, ref.key, MENTION);
    if (!WORK_TRIGGERS.has(run.trigger)) return this.request(run, route, ref.key);

    const epicReply = `${ref.key} has subtasks, so it is an epic. CodeDen can't decompose an epic yet: delegate its subtasks one by one instead.`;
    if (run.status === "replied") return this.finish(run, { status: "success", output: epicReply });
    if (run.status === "pending") await this.handOver(run, project, ref, epicReply);
    // `replied` now if it was an epic; else handed over, so only the move is left.
    if (this.statusOf(run) === "replied") {
      return this.finish(run, { status: "success", output: epicReply });
    }
    await this.deps.statusMoves.move(project, ref, "started", {
      onlyFrom: ["backlog", "unstarted"],
    });
    this.setStatus(run, "dispatched");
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

  private statusOf(run: ItsaplanClaimedRun): string | undefined {
    return this.deps.db
      .select({ status: itsaplanRuns.status })
      .from(itsaplanRuns)
      .where(and(eq(itsaplanRuns.baseUrl, run.baseUrl), eq(itsaplanRuns.runId, run.runId)))
      .get()?.status;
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
    const project = this.agentProject(run);
    if (!project) return;
    await this.deps.tracker().finishRun(project, run.runId, { attempt: run.attempts, ...result });
    this.setStatus(run, "finished");
  }

  /** A project that maps the run's agent: its key reports for the run. */
  private agentProject(run: ItsaplanClaimedRun): Project | undefined {
    return this.deps
      .projects()
      .find(
        (p) =>
          p.tracker?.kind === "itsaplan" &&
          p.tracker.baseUrl === run.baseUrl &&
          p.tracker.identity.itsaplanUserId === run.agentUserId,
      );
  }

  /** The project mapped to the run's issue's itsaplan project, if any. */
  private issueProject(run: ItsaplanClaimedRun): Project | undefined {
    const key = run.issueIdentifier ? issueOf(run.issueIdentifier)?.projectKey : undefined;
    return this.deps
      .projects()
      .find(
        (p) =>
          p.tracker?.kind === "itsaplan" &&
          p.tracker.baseUrl === run.baseUrl &&
          p.tracker.identity.itsaplanUserId === run.agentUserId &&
          p.tracker.projectKey === key,
      );
  }

  private rows(status: RunStatus[]): ItsaplanClaimedRun[] {
    return this.deps.db
      .select()
      .from(itsaplanRuns)
      .where(inArray(itsaplanRuns.status, status))
      .orderBy(asc(itsaplanRuns.claimedAt), asc(itsaplanRuns.runId))
      .all();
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

  private setStatus(run: ItsaplanClaimedRun, status: RunStatus): void {
    this.update(run, { status });
  }

  private update(run: ItsaplanClaimedRun, set: Partial<typeof itsaplanRuns.$inferInsert>): void {
    this.deps.db
      .update(itsaplanRuns)
      .set({ ...set, updatedAt: new Date().toISOString() })
      .where(and(eq(itsaplanRuns.baseUrl, run.baseUrl), eq(itsaplanRuns.runId, run.runId)))
      .run();
  }
}

const REQUEST = (key: string) =>
  `This run is about ${key}: answer there with comment_on_issue when there is something to say.`;
const MENTION = (key: string) =>
  `You were mentioned on ${key}: answer in a comment on it (comment_on_issue; as the orchestrator, have the project's PM post it), and act on it if it asks for work.`;

/** The run's instructions and task, as itsaplan framed them, for the actor's message. */
function framed(run: ItsaplanClaimedRun): { text: string } {
  const head = `itsaplan run ${run.runId} (${run.trigger}${run.issueIdentifier ? `, ${run.issueIdentifier}` : ""})`;
  return {
    text: [head, "", "Instructions:", run.systemPrompt, "", "Task:", run.prompt].join("\n"),
  };
}

/** `KEY-42` → its project key and number. */
function issueOf(
  identifier: string,
): { identifier: string; projectKey: string; number: number } | null {
  const m = /^(.+)-(\d+)$/.exec(identifier);
  return m?.[1] && m[2] ? { identifier, projectKey: m[1], number: Number(m[2]) } : null;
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
