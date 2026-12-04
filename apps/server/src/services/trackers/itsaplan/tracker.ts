import {
  type Project,
  type ProjectTracker,
  type TrackerComment,
  type TrackerIssue,
  TrackerIssueDetails,
  type TrackerPhase,
  type TrackerStatus,
} from "@codeden/contracts";
import { z } from "zod";
import { ServiceError } from "../../errors";
import type { SecretStore } from "../../secrets";
import type {
  CreateTrackerIssue,
  IssueLinks,
  IssueTracker,
  LabelChange,
  LabelResult,
  LinkedDocument,
  SetStatusOptions,
  TrackerCapabilities,
  TrackerCursor,
  TrackerDocument,
  TrackerIssueFull,
  TrackerRef,
  TrackerSyncResult,
} from "../types";
import { ItsaplanClient, ItsaplanNotConnectedError } from "./client";
import { ItsaplanUnreadableError } from "./connection";
import {
  attachDocument,
  type DocumentsTarget,
  type IssueWithAncestors,
  linkedDocuments,
} from "./documents";
import { checklistItemsOf, childrenOf, issueLinksOf } from "./lifecycle";
import { type ItsaplanIssue, issueUrl, toTrackerIssue } from "./map";
import { ItsaplanSync } from "./sync";
import { closingKeywordFor, ItsaplanWriter, parseClosingRefs } from "./write";

type ItsaplanConfig = Extract<NonNullable<ProjectTracker>, { kind: "itsaplan" }>;

/**
 * What the itsaplan adapter does. Hierarchy (subtasks nest 8 levels deep), phases (cycles),
 * dependencies and checklists are synced into the projection since PR D (CDEN-39).
 */
export const ITSAPLAN_CAPABILITIES: TrackerCapabilities = {
  labels: true,
  createLabels: true,
  stateReasons: true,
  issueTypes: true,
  hierarchy: 8,
  phases: true,
  dependencies: true,
  checklists: true,
  priority: true,
  conditionalPolling: true,
  nativePrLinking: false,
  runnerClaim: true,
  statusColumns: true,
  relations: true,
  documents: true,
};

/** A run or chat ack: whether someone stopped it in itsaplan (CDEN-237). */
const CanceledAck = z.object({ canceled: z.boolean() });
/** A run's events ack: where its trace goes on, and whether it was stopped. */
const EventsAck = CanceledAck.extend({ nextOffset: z.number().int().nonnegative() });

/** An ack read through `schema`; one it doesn't match is an error, never "not canceled". */
async function ack<T>(schema: z.ZodType<T>, body: Promise<unknown>, path: string): Promise<T> {
  const parsed = schema.safeParse(await body);
  if (!parsed.success) throw new ItsaplanUnreadableError(path);
  return parsed.data;
}

/** How many of the latest comments `getIssue` carries (the `TrackerIssueDetails` contract). */
const RECENT_COMMENTS = 20;

/** The body of `POST /agent-runs/:id/result` (itsaplan `runner/model.ts` `resultBody`). */
export interface ItsaplanRunResult {
  attempt?: number;
  status: "success" | "failed";
  output?: string | null;
  error?: string | null;
}

/** The AG-UI events CodeDen reports (a subset of itsaplan `model.ts` `AgUiEvent`). */
export type ItsaplanRunEvent =
  | { type: "RUN_STARTED"; threadId?: string }
  | { type: "TEXT_MESSAGE_START"; messageId: string; role: "assistant" }
  | { type: "TEXT_MESSAGE_CONTENT"; messageId: string; delta: string }
  | { type: "TEXT_MESSAGE_END"; messageId: string };

/** The AG-UI events of a chat answer (itsaplan `model.ts` `AgUiEvent`; ids are strings). */
export type ItsaplanChatEvent =
  | { type: "RUN_STARTED"; threadId: string; runId: string }
  | { type: "RUN_FINISHED"; threadId: string; runId: string }
  | { type: "RUN_ERROR"; message: string }
  | Exclude<ItsaplanRunEvent, { type: "RUN_STARTED" }>;

/** The body of `POST /agent-runs/:id/events` (itsaplan `runner/model.ts` `runEventsBody`). */
export interface ItsaplanRunEvents {
  attempt: number;
  offset: number;
  events: ItsaplanRunEvent[];
}

export interface ItsaplanTrackerDeps {
  /** The keychain; the API key is `itsaplan.token`. */
  secrets: SecretStore;
  /**
   * The base URL saved in Settings → Integrations (`settings.integrations.itsaplan.baseUrl`).
   * The key belongs to it alone: a project whose `tracker.baseUrl` differs gets no requests.
   */
  savedBaseUrl: () => string | null;
  /**
   * Every project, for dropping what is kept for an itsaplan project no live project syncs any
   * more (untracked, switched, archived). Without it nothing is dropped.
   */
  projects?: () => Project[];
  /** Tests pass a fake itsaplan. */
  fetch?: typeof fetch;
  log?: (message: string) => void;
}

/**
 * itsaplan behind the tracker seam (FR-I1…FR-I6): `ItsaplanSync` for the reads `TrackerSync`
 * needs, `ItsaplanWriter` for writes and people, both over one `ItsaplanClient` per base URL.
 * The project's `tracker.baseUrl` is the API base and the web origin of its issue links.
 */
export class ItsaplanTracker implements IssueTracker {
  readonly kind = "itsaplan" as const;
  readonly capabilities = ITSAPLAN_CAPABILITIES;

  private readonly clients = new Map<string, { client: ItsaplanClient; sync: ItsaplanSync }>();
  /** One writer per project and config, so its "logged once" state lasts. */
  private readonly writers = new Map<string, { config: string; writer: ItsaplanWriter }>();
  /** Project key → team ref, once the project was read (for links without a request). */
  private readonly teamRefs = new Map<string, string>();
  /** Settings → Integrations is replacing the key and URL: no request until it is done. */
  private changing = false;

  constructor(private readonly deps: ItsaplanTrackerDeps) {}

  /** Settings → Integrations is about to replace the key (and maybe the URL): hold requests. */
  keyChanging(): void {
    this.invalidateKey();
    this.changing = true;
  }

  /** The key in the keychain changed (Settings → Integrations): read it again on next use. */
  invalidateKey(): void {
    this.changing = false;
    for (const { client } of this.clients.values()) client.invalidate();
  }

  async sync(project: Project, cursor: TrackerCursor): Promise<TrackerSyncResult> {
    this.forgetUnused();
    const result = await this.syncOf(project).sync(project, cursor);
    await this.rememberTeam(project);
    return result;
  }

  newComments(project: Project, ref: TrackerRef, sinceCount: number): Promise<TrackerComment[]> {
    return this.syncOf(project).newComments(project, ref, sinceCount);
  }

  async viewerLogin(project: Project): Promise<string | null> {
    return configOf(project).identity.username;
  }

  async getIssue(project: Project, ref: TrackerRef): Promise<TrackerIssueFull> {
    const projectKey = pathKeyOf(project);
    const raw = await this.clientOf(project).get<ItsaplanIssue>(
      `/projects/${encodeURIComponent(projectKey)}/issues/${ref.number}`,
    );
    // The issue's own key: `ref` may be the `#N` placeholder of an issue not synced yet (CDEN-122).
    const known: TrackerRef = { number: ref.number, key: raw.identifier };
    const sync = this.syncOf(project);
    const [comments, author, map, phases] = await Promise.all([
      this.newComments(project, known, 0),
      this.writerOf(project).issueAuthor(known),
      sync.projectCache(project).get(),
      sync.cyclesOf(project).byId([raw.cycle?.id ?? raw.cycleId]),
    ]);
    this.teamRefs.set(projectKey, map.raw.project.teamRef);
    const issue = toTrackerIssue(
      raw,
      { projectId: project.id, project: map, webBaseUrl: configOf(project).baseUrl, phases },
      { comments: comments.length },
    );
    return {
      ...TrackerIssueDetails.parse({
        ...issue,
        author: author.login,
        recentComments: comments.slice(-RECENT_COMMENTS),
      }),
      children: childrenOf(raw),
      links: issueLinksOf(raw),
      checklistItems: checklistItemsOf(raw),
    };
  }

  /** The project's cycles. */
  listPhases(project: Project): Promise<TrackerPhase[]> {
    return this.syncOf(project).phases(project);
  }

  /** Tick or untick one checklist item (an acceptance criterion). */
  async setChecklistItem(
    project: Project,
    _ref: TrackerRef,
    itemId: string,
    done: boolean,
  ): Promise<void> {
    await this.clientOf(project).patch(`/checklists/items/${encodeURIComponent(itemId)}`, {
      done,
    });
  }

  /** The Docs linked to the issue and its ancestors, for its brief; read only when one is built. */
  async linkedDocuments(project: Project, ref: TrackerRef): Promise<LinkedDocument[]> {
    const issue = await this.issueWithAncestors(project, ref);
    return linkedDocuments(await this.documentsTarget(project), issue);
  }

  /** A new Doc in the project, linked to the issue (a leaf's spec). */
  async attachDocument(
    project: Project,
    ref: TrackerRef,
    doc: { title: string; content: string; spec?: boolean },
  ): Promise<TrackerDocument> {
    const issue = await this.issueWithAncestors(project, ref);
    return attachDocument(await this.documentsTarget(project), issue, doc);
  }

  issueAuthor(project: Project, ref: TrackerRef) {
    return this.writerOf(project).issueAuthor(ref);
  }

  commenters(project: Project, ref: TrackerRef) {
    return this.writerOf(project).commenters(ref);
  }

  createIssue(project: Project, issue: CreateTrackerIssue): Promise<TrackerIssue> {
    const caps = this.capabilities;
    return this.writerOf(project).createIssue({
      title: issue.title,
      body: issue.body,
      labels: issue.labels,
      type: caps.issueTypes ? issue.type : undefined,
      parent: caps.hierarchy > 0 ? issue.parent : undefined,
      phase: caps.phases ? issue.phase : undefined,
      blockedBy: caps.dependencies ? issue.blockedBy : undefined,
      checklist: caps.checklists ? issue.checklist : undefined,
    });
  }

  comment(project: Project, ref: TrackerRef, body: string) {
    return this.writerOf(project).comment(ref, body);
  }

  setLabels(
    project: Project,
    ref: TrackerRef,
    change: LabelChange,
    opts: { missing: "create" | "skip" },
  ): Promise<LabelResult> {
    return this.writerOf(project).setLabels(ref, change, opts);
  }

  setStatus(
    project: Project,
    ref: TrackerRef,
    status: TrackerStatus,
    opts?: SetStatusOptions,
  ): Promise<boolean> {
    return this.writerOf(project).setStatus(ref, status, opts);
  }

  /** `blocks`, `relates` and `duplicates` links. */
  link(project: Project, ref: TrackerRef, links: IssueLinks): Promise<void> {
    return this.writerOf(project).link(ref, links);
  }

  /**
   * The issue page `/<team>/issue/<KEY-N>` once the project was read; before that the
   * `/project/<KEY>/issue/<N>` path, which itsaplan redirects to it.
   */
  issueUrl(project: Project, ref: TrackerRef): string {
    const { baseUrl, projectKey } = configOf(project);
    const team = this.teamRefs.get(pathKeyOf(project));
    if (team) return issueUrl(baseUrl, team, ref.key);
    return `${baseUrl.replace(/\/+$/, "")}/project/${encodeURIComponent(projectKey)}/issue/${ref.number}`;
  }

  closingKeywordFor(ref: TrackerRef): string {
    return closingKeywordFor(ref);
  }

  parseClosingRefs(text: string): string[] {
    return parseClosingRefs(text);
  }

  /**
   * `POST /agent-runs/claim` with the key of the agent `project` maps (FR-R1): `{ run }`, or
   * `{ run: null }` when it has none. Through the same URL guard as every other request.
   */
  claimRun(project: Project): Promise<unknown> {
    return this.clientOf(project).post("/agent-runs/claim");
  }

  /** `POST /agent-runs/:id/result` (FR-R2): finish a claimed run; a failure is not retried. */
  async finishRun(project: Project, runId: number, result: ItsaplanRunResult): Promise<void> {
    await this.clientOf(project).post(`/agent-runs/${runId}/result`, result);
  }

  /** `POST /agent-runs/:id/heartbeat` (FR-R3): keep the run leased; `canceled` once stopped. */
  async heartbeatRun(
    project: Project,
    runId: number,
    attempt: number,
  ): Promise<{ canceled: boolean }> {
    const path = `/agent-runs/${runId}/heartbeat`;
    return ack(CanceledAck, this.clientOf(project).post(path, { attempt }), path);
  }

  /**
   * `POST /agent-runs/:id/events` (FR-R3): append AG-UI events to the attempt's trace from
   * `offset` (itsaplan skips the ones it has).
   */
  async runEvents(
    project: Project,
    runId: number,
    body: ItsaplanRunEvents,
  ): Promise<{ nextOffset: number; canceled: boolean }> {
    const path = `/agent-runs/${runId}/events`;
    return ack(EventsAck, this.clientOf(project).post(path, body), path);
  }

  /**
   * Issue `number` of `project` as a claimed run needs it (FR-R2): its text, and whether it has
   * subtasks (a parent, not a leaf).
   */
  async runIssue(
    project: Project,
    number: number,
  ): Promise<{ title: string; description: string; parent: boolean }> {
    const raw = await this.clientOf(project).get<{
      title: string;
      description: string | null;
      subtasks?: unknown[];
    }>(`/projects/${encodeURIComponent(pathKeyOf(project))}/issues/${number}`);
    return {
      title: raw.title,
      description: raw.description ?? "",
      parent: (raw.subtasks?.length ?? 0) > 0,
    };
  }

  /**
   * `POST /agent-chats/claim` (FR-R4): `{ message }`, or `{ message: null }` when none came.
   * itsaplan holds the call until a message turns up (up to its `claimWaitMs`, 30 s at most).
   */
  claimChat(project: Project): Promise<unknown> {
    return this.clientOf(project).post("/agent-chats/claim");
  }

  /** `POST /agent-chats/:id/events` (FR-R4): append the answer's events; extends the lease. */
  chatEvents(
    project: Project,
    messageId: number,
    events: ItsaplanChatEvent[],
  ): Promise<{ canceled: boolean }> {
    const path = `/agent-chats/${messageId}/events`;
    return ack(CanceledAck, this.clientOf(project).post(path, { events }), path);
  }

  /** `POST /agent-chats/:id/heartbeat` (FR-R4): keep the answer leased; `canceled` once stopped. */
  chatHeartbeat(project: Project, messageId: number): Promise<{ canceled: boolean }> {
    const path = `/agent-chats/${messageId}/heartbeat`;
    return ack(CanceledAck, this.clientOf(project).post(path), path);
  }

  /** `POST /agent-chats/:id/result` (FR-R4): close the answer; a failure is not retried. */
  async finishChat(
    project: Project,
    messageId: number,
    result: { status: "success" | "failed"; error?: string },
  ): Promise<void> {
    await this.clientOf(project).post(`/agent-chats/${messageId}/result`, result);
  }

  private async rememberTeam(project: Project): Promise<void> {
    const map = await this.syncOf(project).projectCache(project).get();
    this.teamRefs.set(pathKeyOf(project), map.raw.project.teamRef);
  }

  private issueWithAncestors(project: Project, ref: TrackerRef): Promise<IssueWithAncestors> {
    return this.clientOf(project).get<IssueWithAncestors>(
      `/projects/${encodeURIComponent(pathKeyOf(project))}/issues/${ref.number}`,
    );
  }

  private async documentsTarget(project: Project): Promise<DocumentsTarget> {
    const { baseUrl, projectKey } = configOf(project);
    const map = await this.syncOf(project).projectCache(project).get();
    return {
      client: this.clientOf(project),
      pathKey: pathKeyOf(project),
      projectKey,
      webBaseUrl: baseUrl,
      teamRef: map.raw.project.teamRef,
    };
  }

  /** Drop each kept project key that no live itsaplan project on that URL uses (CDEN-270). */
  private forgetUnused(): void {
    const projects = this.deps.projects?.();
    if (!projects) return;
    const live = new Set<string>();
    for (const p of projects) {
      if (p.archivedAt || p.tracker?.kind !== "itsaplan") continue;
      live.add(`${p.tracker.baseUrl}\n${pathKeyOf(p)}`);
    }
    for (const [baseUrl, { sync }] of this.clients) {
      for (const key of sync.keys()) if (!live.has(`${baseUrl}\n${key}`)) sync.forget(key);
    }
  }

  private entry(project: Project) {
    const { baseUrl } = configOf(project);
    let entry = this.clients.get(baseUrl);
    if (!entry) {
      const client = new ItsaplanClient({
        secrets: this.deps.secrets,
        baseUrl,
        fetch: this.deps.fetch,
        guard: () => this.checkUrl(baseUrl),
      });
      entry = { client, sync: new ItsaplanSync({ client, webBaseUrl: baseUrl }) };
      this.clients.set(baseUrl, entry);
    }
    return entry;
  }

  /** NFR-4: the saved key only ever goes to the saved URL (the CDEN-30 rule, CDEN-108). */
  private checkUrl(baseUrl: string): void {
    if (this.changing) {
      throw new ServiceError(
        503,
        "itsaplan_reconnecting",
        "The itsaplan connection is being changed in Settings → Integrations: try again",
      );
    }
    const saved = this.deps.savedBaseUrl();
    if (!saved) {
      throw new ItsaplanNotConnectedError(
        "itsaplan is not connected. Connect it in Settings → Integrations.",
      );
    }
    if (sameUrl(saved, baseUrl)) return;
    throw new ServiceError(
      409,
      "itsaplan_url_mismatch",
      `This project's itsaplan URL ${baseUrl} is not the one connected in Settings → Integrations (${saved}), so CodeDen won't send it the API key. Set the project's issue tracker to ${saved}.`,
    );
  }

  private clientOf(project: Project): ItsaplanClient {
    return this.entry(project).client;
  }

  private syncOf(project: Project): ItsaplanSync {
    return this.entry(project).sync;
  }

  private writerOf(project: Project): ItsaplanWriter {
    const tracker = configOf(project);
    const config = JSON.stringify(tracker);
    const kept = this.writers.get(project.id);
    if (kept?.config === config) return kept.writer;
    const writer = new ItsaplanWriter({
      client: this.clientOf(project),
      project: this.syncOf(project).projectCache(project),
      projectKey: pathKeyOf(project),
      projectId: project.id,
      webBaseUrl: tracker.baseUrl,
      missingLabels: tracker.missingLabels,
      identityUserId: tracker.identity.itsaplanUserId,
      log: this.deps.log,
    });
    this.writers.set(project.id, { config, writer });
    return writer;
  }
}

/**
 * Same origin (host case and a default port don't matter) and path (trailing slashes don't).
 * A URL that doesn't parse matches nothing, so the check fails closed.
 */
export function sameUrl(a: string, b: string): boolean {
  const norm = (raw: string) => {
    if (!URL.canParse(raw)) return null;
    const url = new URL(raw);
    return `${url.origin}${url.pathname.replace(/\/+$/, "")}`;
  };
  const left = norm(a);
  return left !== null && left === norm(b);
}

/** How requests name the project: its ref when several teams share the key, else the key. */
function pathKeyOf(project: Project): string {
  const tracker = configOf(project);
  return tracker.projectRef ?? tracker.projectKey;
}

function configOf(project: Project): ItsaplanConfig {
  if (project.tracker?.kind !== "itsaplan") {
    throw new ServiceError(409, "itsaplan_not_configured", `${project.name} doesn't use itsaplan`);
  }
  return project.tracker;
}
