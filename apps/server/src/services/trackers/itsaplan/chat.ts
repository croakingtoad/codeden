import type {
  AgentEventOf,
  Project,
  RawEventEnvelope,
  Settings,
  UserInput,
} from "@codeden/contracts";
import { and, eq } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../../db/client";
import { items } from "../../../db/schema";
import type { EventStore } from "../../../events/store";
import { errorMessage, ServiceError } from "../../errors";
import { finalAssistantMessage } from "../../orchestration/asks";
import type { OrchestrationRole } from "../../orchestration/role-sessions";
import type { TrackerRegistry } from "../registry";
import { ItsaplanRateLimitError } from "./client";
import { ItsaplanUnreadableError } from "./connection";
import type { ItsaplanChatEvent, ItsaplanTracker } from "./tracker";

/** itsaplan's chat claim answer (`modules/agents/chat/model.ts` `ClaimChatResponse`). */
const ClaimBody = z.object({
  message: z
    .object({
      id: z.int(),
      threadId: z.string(),
      prompt: z.string(),
      systemPrompt: z.string(),
      attempts: z.int(),
    })
    .nullable(),
});

/** Ties the actor's turn to the chat message it answers, as `runMarker` does for runs. */
export const chatMarker = (messageId: number) => `(itsaplan chat ${messageId})`;
const MARKER = /\(itsaplan chat (\d+)\)/g;

/** itsaplan's longest `TEXT_MESSAGE_CONTENT` delta (`model.ts` `DELTA_LIMIT`). */
const DELTA_LIMIT = 12_000;
/** A chat whose next step failed this many times in a row is dropped (as CDEN-181 for runs). */
const MAX_FAILURES = 10;
const MAX_BACKOFF_MS = 15 * 60_000;

export interface ItsaplanChatRelayDeps {
  projects: () => Project[];
  settings: () => Settings;
  /** Picks the agents to claim for: those whose tracker has `capabilities.runnerClaim` (FR-S2). */
  trackers: Pick<TrackerRegistry, "forProject">;
  tracker: () => Pick<ItsaplanTracker, "claimChat" | "chatEvents" | "chatHeartbeat" | "finishChat">;
  sendToRole(role: OrchestrationRole, projectId: string | null, input: UserInput): Promise<unknown>;
  /** Actor turns: the answer to a chat message is the final message of its marked turn. */
  events?: Pick<EventStore, "subscribe">;
  /** The turn's items, to find the marker and the final message. */
  db: Db;
  /** Whether itsaplan is synced at all; default: unless `CODEDEN_ITSAPLAN_SYNC=0`. */
  enabled?: () => boolean;
  /** Claim interval per agent (default 60 s, the sync interval); failures back off from it. */
  intervalMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

/** A claimed chat message, held in memory while it is answered. */
interface Chat {
  id: number;
  threadId: string;
  /** The agent's project that reports for it. */
  project: Project;
  /** `asking`: not yet sent to the actor; `answering`: sent; `answered`: reply ready. */
  step: "asking" | "answering" | "answered";
  text: string;
  reply: { status: "success" | "failed"; text: string } | null;
  /** The reply's events reached itsaplan; only the result is left. */
  eventsSent: boolean;
  failures: number;
  busy: boolean;
}

interface AgentState {
  nextAt: number;
  failures: number;
  claiming: boolean;
  /** itsaplan answered 409: the agent has an endpoint URL. No claims until settings change. */
  refused: boolean;
}

/**
 * The chat relay (FR-R4). On each sync tick, every agent mapped by an itsaplan project (by the
 * `runnerClaim` capability) is claimed for at most once per interval (NFR-2): one
 * `POST /agent-chats/claim`, which itsaplan holds until a message comes. A claimed message goes to
 * the agent's only project's actor, else the default project's PM, else the orchestrator. The
 * actor's final message of that turn is posted back as the answer's events and result. Until
 * then each tick heartbeats the answer, so itsaplan keeps it leased; a step that fails is tried
 * again on the next tick. Messages wait in itsaplan while CodeDen is not running; one claimed
 * when CodeDen stops is handed out again when its lease runs out.
 */
export class ItsaplanChatRelay {
  private readonly agents = new Map<string, AgentState>();
  private readonly chats = new Map<string, Chat>();
  /** itsaplan's rate limit per base URL (epoch ms): no chat calls until then (NFR-2). */
  private readonly limitedUntil = new Map<string, number>();
  private unsubscribe: (() => void) | null = null;
  /** Set by `stop()`: no new claims, and a claim that resolves late is not acted on. */
  private stopped = false;

  constructor(private readonly deps: ItsaplanChatRelayDeps) {}

  start(): void {
    this.stopped = false;
    this.unsubscribe ??= this.deps.events?.subscribe((events) => this.onEvents(events)) ?? null;
  }

  /**
   * Stop taking new work. A claim itsaplan still holds is not aborted, but a message it hands out
   * after this is not sent to the actor: itsaplan has no way to give a claim back, and a failed
   * result is never retried, so the message is left to its lease and handed out again.
   */
  stop(): void {
    this.stopped = true;
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** The itsaplan connection was saved again: claim for every agent at the next tick. */
  settingsChanged(): void {
    for (const state of this.agents.values()) Object.assign(state, newState());
  }

  /** One sync tick: claim for every agent that is due, and take every chat one step on. */
  async tick(): Promise<void> {
    if (this.stopped) return;
    const now = this.now();
    for (const [key, project] of this.mapped()) {
      const state = this.agents.get(key) ?? newState();
      this.agents.set(key, state);
      if (state.refused || state.claiming || now < state.nextAt || this.limited(project)) continue;
      // Not awaited: itsaplan holds the claim until a message comes, and the tick goes on.
      void this.claimFor(project);
    }
    await Promise.all([...this.chats.values()].map((chat) => this.step(chat)));
  }

  /** An actor's turn ended: the chats it answered (by marker) get its final message. */
  onEvents(events: RawEventEnvelope[]): void {
    for (const e of events) {
      if (!e.sessionId || !isTurnEnd(e.type)) continue;
      const { turnId } = e.payload as AgentEventOf<"turn.completed">;
      const ids = this.answered(e.sessionId, turnId);
      if (ids.length === 0) continue;
      const text =
        finalAssistantMessage(this.deps.db, e.sessionId, turnId) ??
        "(The actor finished without an answer.)";
      const status = e.type === "agent.turn.completed" ? "success" : "failed";
      for (const chat of this.chats.values()) {
        if (!ids.includes(chat.id) || chat.step !== "answering") continue;
        chat.reply = { status, text };
        chat.step = "answered";
        void this.step(chat);
      }
    }
  }

  /** Claim once for `project`'s agent now (the tick calls this when the agent is due). */
  async claimFor(project: Project): Promise<void> {
    if (!this.deps.trackers.forProject(project)?.capabilities.runnerClaim) return;
    const key = agentKey(project);
    const state = this.agents.get(key) ?? newState();
    this.agents.set(key, state);
    const interval = this.deps.intervalMs ?? 60_000;
    state.claiming = true;
    try {
      const parsed = ClaimBody.safeParse(await this.deps.tracker().claimChat(project));
      if (!parsed.success) throw new ItsaplanUnreadableError("/agent-chats/claim");
      const message = parsed.data.message;
      state.failures = 0;
      state.nextAt = this.now() + interval;
      // Stopped while itsaplan held the claim: leave the message to its lease (see `stop`).
      if (!message || this.stopped) return;
      const chat: Chat = {
        id: message.id,
        threadId: message.threadId,
        project,
        step: "asking",
        text: framed(message),
        reply: null,
        eventsSent: false,
        failures: 0,
        busy: false,
      };
      // The same message handed out again (its lease ran out) replaces the one held.
      this.chats.set(chatKey(project, message.id), chat);
      await this.step(chat);
    } catch (error) {
      if (error instanceof ServiceError && error.code === "itsaplan_conflict") {
        // The agent has an endpoint URL: itsaplan sends its chats there (the runner says so).
        state.refused = true;
        return;
      }
      if (error instanceof ItsaplanRateLimitError) {
        // Not a failure: wait out the limit, then claim again.
        this.limit(project, error);
        return;
      }
      state.failures++;
      state.nextAt = this.now() + Math.min(interval * 2 ** (state.failures - 1), MAX_BACKOFF_MS);
      this.deps.log?.(`itsaplan: claiming chat messages failed: ${errorMessage(error)}`);
    } finally {
      state.claiming = false;
    }
  }

  /** Take `chat` one step on: ask the actor, keep the answer leased, or post the reply. */
  private async step(chat: Chat): Promise<void> {
    if (chat.busy || this.limited(chat.project)) return;
    chat.busy = true;
    const tracker = this.deps.tracker();
    try {
      if (chat.step === "asking") {
        // Answering before the message is sent: a fast turn must find the chat waiting.
        chat.step = "answering";
        try {
          await this.ask(chat);
        } catch (error) {
          chat.step = "asking";
          throw error;
        }
      } else if (chat.step === "answering") {
        const { canceled } = await tracker.chatHeartbeat(chat.project, chat.id);
        if (canceled) this.drop(chat, "stopped in itsaplan");
      } else if (chat.reply) {
        if (!chat.eventsSent) {
          const { canceled } = await tracker.chatEvents(chat.project, chat.id, replyEvents(chat));
          if (canceled) return this.drop(chat, "stopped in itsaplan");
          chat.eventsSent = true;
        }
        const { status, text } = chat.reply;
        await tracker.finishChat(
          chat.project,
          chat.id,
          status === "success" ? { status } : { status, error: text },
        );
        this.drop(chat, null);
      }
      chat.failures = 0;
    } catch (error) {
      // A rate limit is waited out, not counted: a short limit must not lose the answer.
      if (error instanceof ItsaplanRateLimitError) return this.limit(chat.project, error);
      chat.failures++;
      const reason = errorMessage(error);
      this.deps.log?.(`itsaplan: chat ${chat.id}: ${reason}`);
      if (chat.failures >= MAX_FAILURES) this.drop(chat, `gave up: ${reason}`);
    } finally {
      chat.busy = false;
    }
  }

  private async ask(chat: Chat): Promise<void> {
    const route = this.route(chat.project);
    const tail = `Reply to the person in the itsaplan chat: your final message of this turn is posted there as your answer ${chatMarker(chat.id)}.`;
    await this.deps.sendToRole(route.role, route.projectId, {
      text: `${chat.text}\n\n${tail}`,
      attachments: [],
      from: "codeden",
    });
  }

  /** The agent's only project's actor, else the default project's PM, else the orchestrator. */
  private route(project: Project): { role: OrchestrationRole; projectId: string | null } {
    const own = this.agentProjects(project);
    const only = own.length === 1 ? own[0] : undefined;
    if (only?.tracker?.kind === "itsaplan") {
      const role = only.tracker.identity.actsAs;
      return { role, projectId: role === "pm" ? only.id : null };
    }
    const defaultId = this.deps.settings().integrations.itsaplan.defaultProjectId;
    const fallback = own.find((p) => p.id === defaultId);
    if (fallback) return { role: "pm", projectId: fallback.id };
    return { role: "orchestrator", projectId: null };
  }

  /** Whether itsaplan's rate limit for `project`'s base URL is still in force. */
  private limited(project: Project): boolean {
    const until = this.limitedUntil.get(baseUrlOf(project));
    return until !== undefined && until > this.now();
  }

  private limit(project: Project, error: ItsaplanRateLimitError): void {
    // Keep the later reset: a long-held claim's 429 can land after a longer one.
    const key = baseUrlOf(project);
    this.limitedUntil.set(key, Math.max(this.limitedUntil.get(key) ?? 0, error.resetAt));
    this.deps.log?.(`itsaplan: chat relay waits: ${error.message}`);
  }

  private drop(chat: Chat, why: string | null): void {
    this.chats.delete(chatKey(chat.project, chat.id));
    if (why) this.deps.log?.(`itsaplan: chat ${chat.id}: ${why}`);
  }

  /** Non-archived projects that map the same agent as `project`. */
  private agentProjects(project: Project): Project[] {
    const key = agentKey(project);
    return this.deps.projects().filter((p) => p.archivedAt === null && agentKey(p) === key);
  }

  /** One project per mapped agent (`baseUrl#userId`), of the trackers that claim (FR-S2). */
  private mapped(): Map<string, Project> {
    const enabled = this.deps.enabled ?? (() => process.env.CODEDEN_ITSAPLAN_SYNC !== "0");
    const out = new Map<string, Project>();
    if (!enabled()) return out;
    for (const project of this.deps.projects()) {
      if (project.archivedAt !== null) continue;
      if (!this.deps.trackers.forProject(project)?.capabilities.runnerClaim) continue;
      const key = agentKey(project);
      if (key && !out.has(key)) out.set(key, project);
    }
    return out;
  }

  /** Chat message ids whose marker is in the turn's user messages. */
  private answered(sessionId: string, turnId: string): number[] {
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

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }
}

function newState(): AgentState {
  return { nextAt: 0, failures: 0, claiming: false, refused: false };
}

/** The claim's config (agent, base URL) is the itsaplan tracker's; "" for any other tracker. */
function agentKey(project: Project): string {
  const tracker = project.tracker;
  if (tracker?.kind !== "itsaplan") return "";
  return `${tracker.baseUrl}#${tracker.identity.itsaplanUserId}`;
}

function baseUrlOf(project: Project): string {
  return project.tracker?.kind === "itsaplan" ? project.tracker.baseUrl : "";
}

function chatKey(project: Project, messageId: number): string {
  return `${agentKey(project)}#${messageId}`;
}

/** The message as itsaplan framed it (the conversation so far), for the actor. */
function framed(message: { id: number; systemPrompt: string; prompt: string }): string {
  return [
    `itsaplan chat message ${message.id}`,
    "",
    "Instructions:",
    message.systemPrompt,
    "",
    "Message:",
    message.prompt,
  ].join("\n");
}

/** The reply as one AG-UI text message, cut to itsaplan's delta limit. */
function replyEvents(chat: Chat): ItsaplanChatEvent[] {
  const ids = { threadId: chat.threadId, runId: String(chat.id) };
  const messageId = `codeden-${chat.id}`;
  // itsaplan takes at most 200 events a report: the longest reply fits in 150 deltas.
  const text = (chat.reply?.text ?? "").slice(0, 150 * DELTA_LIMIT);
  if (chat.reply?.status === "failed") {
    return [
      { type: "RUN_STARTED", ...ids },
      { type: "RUN_ERROR", message: text.slice(0, 2000) },
    ];
  }
  const deltas: ItsaplanChatEvent[] = [];
  for (let at = 0; at < text.length; ) {
    let end = Math.min(at + DELTA_LIMIT, text.length);
    // Never split a surrogate pair across two deltas.
    if (end < text.length && /[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end--;
    deltas.push({ type: "TEXT_MESSAGE_CONTENT", messageId, delta: text.slice(at, end) });
    at = end;
  }
  return [
    { type: "RUN_STARTED", ...ids },
    { type: "TEXT_MESSAGE_START", messageId, role: "assistant" },
    ...deltas,
    { type: "TEXT_MESSAGE_END", messageId },
    { type: "RUN_FINISHED", ...ids },
  ];
}

function isTurnEnd(type: string): boolean {
  return (
    type === "agent.turn.completed" ||
    type === "agent.turn.failed" ||
    type === "agent.turn.interrupted"
  );
}
