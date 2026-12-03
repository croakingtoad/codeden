import type { ItsaplanRunnerStatus, Project } from "@codeden/contracts";
import { and, asc, eq, sql } from "drizzle-orm";
import { z } from "zod";
import type { Db } from "../../../db/client";
import { itsaplanRuns } from "../../../db/schema";
import { errorMessage, ServiceError } from "../../errors";
import type { TrackerRegistry } from "../registry";
import { ItsaplanUnreadableError } from "./connection";
import { resumedStatus } from "./progress";

/**
 * itsaplan's claim answer (`modules/agents/runner/model.ts` `ClaimResponse`, fixture
 * `runner-claim.json`). `trigger` stays a string: a trigger itsaplan adds later must not make
 * CodeDen drop a run it already took.
 */
const ClaimBody = z.object({
  run: z
    .object({
      id: z.int(),
      trigger: z.string(),
      prompt: z.string(),
      systemPrompt: z.string(),
      attempts: z.int(),
      traceEvents: z.boolean(),
      issueId: z.int().nullable(),
      issueIdentifier: z.string().nullable(),
      sessionId: z.string().nullable().optional(),
    })
    .nullable(),
});
type ClaimedRunBody = NonNullable<z.infer<typeof ClaimBody>["run"]>;

/** A claimed run as stored, waiting for dispatch (CDEN-58). */
export type ItsaplanClaimedRun = typeof itsaplanRuns.$inferSelect;

export interface ItsaplanRunnerDeps {
  db: Db;
  projects: () => Project[];
  /** Picks the projects to claim for: those whose tracker has `capabilities.runnerClaim` (FR-S2). */
  trackers: Pick<TrackerRegistry, "forProject">;
  /** `POST /agent-runs/claim` with the key of the agent `project` maps (`ItsaplanTracker.claimRun`). */
  claim: (project: Project) => Promise<unknown>;
  /** Whether itsaplan is synced at all; default: unless `CODEDEN_ITSAPLAN_SYNC=0`. */
  enabled?: () => boolean;
  /** Claim interval per agent (default 60 s, the sync interval); failures back off from it. */
  intervalMs?: number;
  now?: () => number;
  log?: (message: string) => void;
}

interface AgentState {
  nextAt: number;
  failures: number;
  running: boolean;
  /** When this agent started being claimed for. */
  since: string;
  lastError: string | null;
  /** itsaplan answered 409: the agent has an endpoint URL. No claims until settings change. */
  refused: { detail: string; since: string } | null;
}

const MAX_BACKOFF_MS = 15 * 60_000;

/**
 * The runner claim loop (FR-R1). On each sync tick, every agent mapped by a non-archived itsaplan
 * project is claimed for at most once per interval (NFR-2): one `POST /agent-runs/claim`. A claim
 * hands a run out once per lease, so the run is stored before anything else happens to it, and a
 * run handed out again (its lease ran out) updates the same row. A 409 means the agent has an
 * endpoint URL, so itsaplan sends its runs there: claiming stops until `settingsChanged()`.
 * Stored runs wait as `pending` for dispatch (CDEN-58, `pending()`).
 */
export class ItsaplanRunner {
  private readonly agents = new Map<string, AgentState>();
  /** Set by `stop()`: no new claims, and a run claimed late is not stored. */
  private stopped = false;

  constructor(private readonly deps: ItsaplanRunnerDeps) {}

  /**
   * Stop taking new work (server shutdown). A claim itsaplan still holds is not aborted, but a run
   * it hands out after this is not stored, so it is never dispatched: itsaplan has no way to give
   * a claim back, so the run is left to its lease and handed out again.
   */
  stop(): void {
    this.stopped = true;
  }

  /** One sync tick: claim for every agent that is due. */
  tick(): void {
    if (this.stopped) return;
    const now = this.now();
    for (const [key, project] of this.mapped()) {
      const state = this.agents.get(key);
      if (!state || state.refused || state.running || now < state.nextAt) continue;
      void this.claimFor(project, state);
    }
  }

  /** The itsaplan connection was saved again: claim for every agent at the next tick. */
  settingsChanged(): void {
    for (const state of this.agents.values()) {
      state.refused = null;
      state.failures = 0;
      state.nextAt = 0;
    }
  }

  /** What Settings → Integrations → itsaplan shows (`ItsaplanIntegrationStatus.runner`). */
  status(): ItsaplanRunnerStatus {
    const states = [...this.mapped().keys()].flatMap((key) => this.agents.get(key) ?? []);
    const refused = states.find((s) => s.refused)?.refused;
    if (refused) return { state: "endpoint_url", detail: refused.detail, since: refused.since };
    if (states.length === 0) return { state: "off", detail: null, since: null };
    return {
      state: "polling",
      detail: states.find((s) => s.lastError)?.lastError ?? null,
      since: states.map((s) => s.since).sort()[0] ?? null,
    };
  }

  /** Claimed runs not dispatched yet, oldest first: the seam CDEN-58 dispatches from. */
  pending(): ItsaplanClaimedRun[] {
    return this.deps.db
      .select()
      .from(itsaplanRuns)
      .where(eq(itsaplanRuns.status, "pending"))
      .orderBy(asc(itsaplanRuns.claimedAt), asc(itsaplanRuns.runId))
      .all();
  }

  /** Claim once for `project`'s agent now (the tick calls this when the agent is due). */
  async claimFor(project: Project, state = this.stateOf(project)): Promise<void> {
    const tracker = project.tracker;
    if (!this.deps.trackers.forProject(project)?.capabilities.runnerClaim) return;
    // The claim's own config (agent, base URL) is the itsaplan tracker's; nothing else claims.
    if (tracker?.kind !== "itsaplan") return;
    const interval = this.deps.intervalMs ?? 60_000;
    state.running = true;
    try {
      const parsed = ClaimBody.safeParse(await this.deps.claim(project));
      if (!parsed.success) throw new ItsaplanUnreadableError("/agent-runs/claim");
      // Stopped while itsaplan held the claim: leave the run to its lease (see `stop`).
      if (parsed.data.run && !this.stopped) {
        this.save(tracker.baseUrl, tracker.identity.itsaplanUserId, parsed.data.run);
      }
      state.failures = 0;
      state.lastError = null;
      state.nextAt = this.now() + interval;
    } catch (error) {
      if (isEndpointUrlConflict(error)) {
        state.refused = { detail: errorMessage(error), since: this.isoNow() };
        this.deps.log?.(
          `itsaplan: @${tracker.identity.username} has an endpoint URL, so CodeDen stops claiming its runs: ${errorMessage(error)}`,
        );
        return;
      }
      state.failures++;
      state.lastError = errorMessage(error);
      state.nextAt = this.now() + Math.min(interval * 2 ** (state.failures - 1), MAX_BACKOFF_MS);
      this.deps.log?.(`itsaplan: claiming runs failed: ${state.lastError}`);
    } finally {
      state.running = false;
    }
  }

  /**
   * Store a claimed run. Idempotent: the same run claimed again (its lease ran out, or a restart
   * lost the lease) updates its attempt and text, never its status, so it is dispatched once and
   * its progress is reported under the new attempt (CDEN-59). The one exception: a run given up
   * while its work went on (itsaplan was down, its lease was lost) goes back to being reported
   * when that work is there, so a result that comes later still reaches itsaplan (CDEN-201).
   */
  private save(baseUrl: string, agentUserId: string, run: ClaimedRunBody): void {
    const now = this.isoNow();
    const fields = {
      agentUserId,
      trigger: run.trigger,
      prompt: run.prompt,
      systemPrompt: run.systemPrompt,
      attempts: run.attempts,
      traceEvents: run.traceEvents,
      issueId: run.issueId,
      issueIdentifier: run.issueIdentifier,
      sessionId: run.sessionId ?? null,
      // A new attempt has a trace of its own in itsaplan: its events start again from 0.
      eventOffset: 0,
      updatedAt: now,
    };
    const stored = this.deps.db
      .insert(itsaplanRuns)
      .values({ baseUrl, runId: run.id, ...fields, status: "pending", claimedAt: now })
      .onConflictDoUpdate({
        target: [itsaplanRuns.baseUrl, itsaplanRuns.runId],
        set: fields,
        // An older attempt answered late never overwrites a newer one.
        where: sql`${itsaplanRuns.attempts} <= ${run.attempts}`,
      })
      .returning()
      .get();
    if (stored?.status !== "given_up") return;
    const status = resumedStatus(this.deps.db, this.deps.projects(), stored);
    if (!status) return;
    this.deps.db
      .update(itsaplanRuns)
      .set({ status, failures: 0, lastError: null })
      .where(and(eq(itsaplanRuns.baseUrl, baseUrl), eq(itsaplanRuns.runId, run.id)))
      .run();
  }

  /** One project per mapped agent (`baseUrl#userId`); a new agent is due at once. */
  private mapped(): Map<string, Project> {
    const enabled = this.deps.enabled ?? (() => process.env.CODEDEN_ITSAPLAN_SYNC !== "0");
    const out = new Map<string, Project>();
    if (!enabled()) return out;
    for (const project of this.deps.projects()) {
      if (project.archivedAt !== null) continue;
      if (!this.deps.trackers.forProject(project)?.capabilities.runnerClaim) continue;
      const key = agentKey(project);
      if (!out.has(key)) out.set(key, project);
    }
    for (const key of out.keys()) {
      if (!this.agents.has(key)) this.agents.set(key, this.newState());
    }
    return out;
  }

  private stateOf(project: Project): AgentState {
    const key = agentKey(project);
    let state = this.agents.get(key);
    if (!state) {
      state = this.newState();
      this.agents.set(key, state);
    }
    return state;
  }

  private newState(): AgentState {
    return {
      nextAt: 0,
      failures: 0,
      running: false,
      since: this.isoNow(),
      lastError: null,
      refused: null,
    };
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private isoNow(): string {
    return new Date(this.now()).toISOString();
  }
}

function agentKey(project: Project): string {
  const tracker = project.tracker;
  if (tracker?.kind !== "itsaplan") return "";
  return `${tracker.baseUrl}#${tracker.identity.itsaplanUserId}`;
}

/**
 * itsaplan's claim answers 409 only for an agent with an invocation URL (`assertRunnerDrained`).
 * CodeDen's own 409s (not connected, URL mismatch) carry other codes and are ordinary failures.
 */
function isEndpointUrlConflict(error: unknown): boolean {
  return error instanceof ServiceError && error.code === "itsaplan_conflict";
}
