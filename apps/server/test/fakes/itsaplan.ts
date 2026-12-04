import { readFileSync } from "node:fs";
import { join } from "node:path";
import type { Project, ProjectTracker } from "@codeden/contracts";

/**
 * An in-process itsaplan for tests (CDEN-29, FR-I6), plugged into `ItsaplanClient` as `fetch`.
 * It answers the routes the adapter calls (`client.ts`, `sync.ts`, `write.ts`) with the shapes
 * and error messages of the CDEN-24 fixtures in `test/fixtures/itsaplan`, and keeps a board
 * marker (`board:<projectId>`) that moves on every issue or label change, as itsaplan's does,
 * and an `issue:<id>` marker per issue that also moves on its links (the source's) and
 * checklists, which leave the issue's `updatedAt` alone.
 */

const FIXTURES = join(import.meta.dirname, "../fixtures/itsaplan");

function fixture<T>(name: string): T {
  return (JSON.parse(readFileSync(join(FIXTURES, name), "utf8")) as { response: { body: T } })
    .response.body;
}

interface FakeUser {
  userId: string;
  username: string;
  name: string;
  kind: "member" | "agent";
}

interface FakeIssue {
  id: number;
  sequenceNumber: number;
  title: string;
  description: string | null;
  columnId: number;
  typeId: number | null;
  labelIds: number[];
  parentId: number | null;
  cycleId: number | null;
  priority: string | null;
  assigneeUserId: string | null;
  delegateUserId: string | null;
  initiative: { id: number; title: string } | null;
  createdAt: string;
  updatedAt: string;
  statusSince: string;
  archivedAt: string | null;
}

interface FakeEntry {
  id: number;
  issueId: number;
  kind: "comment" | "activity";
  action: string | null;
  actorUserId: string | null;
  actorName: string | null;
  body: string | null;
  createdAt: string;
}

interface FakeChecklist {
  id: number;
  issueId: number;
  title: string;
  items: Array<{ id: number; content: string; done: boolean }>;
}

type ProjectBody = {
  project: { id: number; key: string; teamRef: string; requireClosedChecklists: boolean };
  columns: Array<{ id: number; stateType: string }>;
  labels: Array<{ id: number; projectId: number; groupId: null; name: string; color: string }>;
  assignees: Array<Record<string, unknown> & { userId: string; username: string }>;
} & Record<string, unknown>;

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    readonly code?: string,
  ) {
    super(message);
  }
}

export interface FakeItsaplanOptions {
  /** The API key requests must carry as `x-api-key`. */
  key?: string;
  /** The account the key belongs to (the author of what CodeDen writes). */
  viewer?: string;
}

export class FakeItsaplan {
  readonly key: string;
  readonly project: ProjectBody;
  readonly viewer: FakeUser;
  readonly issues = new Map<number, FakeIssue>();
  readonly entries: FakeEntry[] = [];
  readonly checklists: FakeChecklist[] = [];
  readonly links: Array<{ id: number; from: number; to: number; kind: string }> = [];
  readonly cycles: Array<{ id: number; name: string; startDate: string; endDate: string }> = [];
  /** When set, `GET .../cycles` answers 403 with this message (cycles off, or no permission). */
  cyclesDenied: string | null = null;
  /** Docs (CDEN-45): `issueIds` are the issues each is linked to. */
  readonly documents: Array<{
    id: number;
    title: string;
    content: string;
    archived: boolean;
    issueIds: number[];
    /** itsaplan's free-form Doc metadata: set on create, replaced whole by an update that sends it. */
    metadata: Record<string, unknown>;
    /** itsaplan's optimistic-lock version: a PATCH sends the one it read. */
    version: number;
    /** A locked Doc refuses edits with 409, as itsaplan does. */
    locked?: boolean;
  }> = [];
  /** Every request, `METHOD /path?query`, for tests that count calls. */
  readonly requests: string[] = [];
  /** Runs queued for the key's agent, handed out by `POST /agent-runs/claim` (one per claim). */
  readonly runQueue: Array<Record<string, unknown>> = [];
  /** Results reported with `POST /agent-runs/:id/result` (FR-R2), in order. */
  readonly runResults: Array<Record<string, unknown>> = [];
  /** Heartbeats (`POST /agent-runs/:id/heartbeat`, FR-R3): run id and attempt, in order. */
  readonly heartbeats: Array<{ runId: number; attempt: unknown }> = [];
  /** Each run attempt's trace (`POST /agent-runs/:id/events`), keyed `runId#attempt`. */
  readonly traces = new Map<string, Array<Record<string, unknown>>>();
  /** Runs someone stopped: heartbeats and events answer `canceled`. */
  readonly canceledRuns = new Set<number>();
  /** Chat messages queued for the key's agent, handed out by `POST /agent-chats/claim`. */
  readonly chatQueue: Array<Record<string, unknown>> = [];
  /** Each chat answer's events (`POST /agent-chats/:id/events`), keyed by message id. */
  readonly chatEvents = new Map<number, Array<Record<string, unknown>>>();
  /** Chat results (`POST /agent-chats/:id/result`), in order. */
  readonly chatResults: Array<Record<string, unknown>> = [];
  /** Chat heartbeats (`POST /agent-chats/:id/heartbeat`): message ids, in order. */
  readonly chatHeartbeats: number[] = [];
  /** Chat answers someone stopped: heartbeats and events answer `canceled`. */
  readonly canceledChats = new Set<number>();
  /** The agent's invocation URL: set, claims answer 409 as itsaplan's do. */
  invocationUrl: string | null = null;
  private readonly users = new Map<string, FakeUser>();
  /** Other agents' keys (CDEN-119): each authenticates as its own agent. */
  private readonly otherKeys = new Map<string, FakeUser>();
  /** Who the request being answered authenticated as. */
  private actor!: FakeUser;
  private rev = 0;
  private readonly issueRev = new Map<number, number>();
  private clock = Date.parse("2026-12-01T09:00:00.000Z");
  private nextId = 1000;

  constructor(opts: FakeItsaplanOptions = {}) {
    this.key = opts.key ?? "itsaplan-test-key";
    this.project = fixture<ProjectBody>("project.json");
    for (const a of this.project.assignees) {
      this.users.set(a.username, {
        userId: a.userId,
        username: a.username,
        name: String(a.name ?? a.username),
        kind: a.kind === "agent" ? "agent" : "member",
      });
    }
    this.viewer = this.user(opts.viewer ?? "codeden", "agent");
  }

  /** Another agent's API key, valid alongside `key` (a key swapped in Settings → Integrations). */
  addKey(key: string, username: string): FakeUser {
    const agent = this.user(username, "agent");
    this.otherKeys.set(key, agent);
    return agent;
  }

  get projectKey(): string {
    return this.project.project.key;
  }

  /** A project member (created on first use). */
  user(username: string, kind: FakeUser["kind"] = "member"): FakeUser {
    let user = this.users.get(username);
    if (!user) {
      user = { userId: `user-${username}`, username, name: username, kind };
      this.users.set(username, user);
      this.project.assignees.push({ ...user, image: null, canAssign: true });
      this.bump();
    }
    return user;
  }

  /** A label the project has (created on first use); its id. */
  label(name: string): number {
    const found = this.project.labels.find((l) => l.name === name);
    if (found) return found.id;
    const label = {
      id: this.id(),
      projectId: this.project.project.id,
      groupId: null,
      name,
      color: "#6b7280",
    };
    this.project.labels.push(label);
    this.bump();
    return label.id;
  }

  /** The first column of a stateType, in board order. */
  column(stateType: string): number {
    const column = this.project.columns.find((c) => c.stateType === stateType);
    if (!column) throw new Error(`no ${stateType} column`);
    return column.id;
  }

  /** An issue someone filed, in the first backlog column. */
  addIssue(input: {
    title: string;
    description?: string | null;
    labels?: string[];
    author?: string;
    columnId?: number;
  }): FakeIssue {
    const now = this.tick();
    const issue: FakeIssue = {
      id: this.id(),
      sequenceNumber: this.nextNumber(),
      title: input.title,
      description: input.description ?? null,
      columnId: input.columnId ?? this.column("backlog"),
      typeId: null,
      labelIds: (input.labels ?? []).map((name) => this.label(name)),
      parentId: null,
      cycleId: null,
      priority: null,
      assigneeUserId: null,
      delegateUserId: null,
      initiative: null,
      createdAt: now,
      updatedAt: now,
      statusSince: now,
      archivedAt: null,
    };
    this.issues.set(issue.id, issue);
    this.log(issue.id, "activity", this.user(input.author ?? "ann"), null, "created");
    this.bump(issue.id);
    return issue;
  }

  /** A cycle of the project. */
  addCycle(name: string, startDate: string, endDate: string): number {
    const cycle = { id: this.id(), name, startDate, endDate };
    this.cycles.push(cycle);
    this.bump();
    return cycle.id;
  }

  /** Someone links two issues: `from` blocks, relates to or duplicates `to`. */
  linkIssues(from: number, to: number, kind: string): void {
    this.link(this.mustIssue(from).id, { targetIssueId: to, kind });
  }

  /** Someone removes a link; like adding one, only the source's markers move. */
  unlinkIssues(from: number, to: number): void {
    const index = this.links.findIndex((l) => l.from === from && l.to === to);
    if (index < 0) throw new Error("no such link");
    this.links.splice(index, 1);
    this.bump(from);
  }

  /** Someone adds a checklist to the issue; its `updatedAt` stays. */
  addChecklist(issueId: number, items: string[]): FakeChecklist {
    const list: FakeChecklist = { id: this.id(), issueId, title: "Checklist", items: [] };
    this.checklists.push(list);
    this.addItems(list.id, { items: items.map((content) => ({ content })) });
    return list;
  }

  /** Someone ticks or unticks a checklist item; its issue's `updatedAt` stays. */
  setItem(itemId: number, done: boolean): void {
    this.patchItem(itemId, { done });
  }

  /** Someone edits the issue: it moves to the top of `updatedFrom` and the board marker moves. */
  touch(issueId: number, change: (issue: FakeIssue) => void = () => {}): void {
    const issue = this.mustIssue(issueId);
    change(issue);
    issue.updatedAt = this.tick();
    this.bump(issue.id);
  }

  /** Someone comments. itsaplan doesn't move the issue's `updatedAt` for a comment. */
  addComment(issueId: number, author: string, body: string): FakeEntry {
    return this.log(this.mustIssue(issueId).id, "comment", this.user(author), body);
  }

  /** Queue a run for the agent (the shape of `runner-claim.json`), with its fields overridden. */
  queueRun(run: Record<string, unknown> = {}): Record<string, unknown> {
    const base = fixture<{ run: Record<string, unknown> }>("runner-claim.json").run;
    const queued = { ...base, id: this.id(), ...run };
    this.runQueue.push(queued);
    return queued;
  }

  /** A Doc in the project, linked to the given issues (by internal id). */
  addDocument(title: string, content: string, issueIds: number[] = [], archived = false) {
    const doc: FakeItsaplan["documents"][number] = {
      id: this.id(),
      title,
      content,
      archived,
      issueIds,
      metadata: {},
      version: 1,
    };
    this.documents.push(doc);
    return doc;
  }

  /** The issue by its project number. */
  byNumber(number: number): FakeIssue | undefined {
    return [...this.issues.values()].find((i) => i.sequenceNumber === number);
  }

  readonly fetch: typeof fetch = async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const method = init?.method ?? "GET";
    const path = url.pathname.replace(/^\/api/, "");
    this.requests.push(`${method} ${path}${url.search}`);
    const headers = new Headers(init?.headers);
    const key = headers.get("x-api-key");
    const actor = key === this.key ? this.viewer : this.otherKeys.get(key ?? "");
    if (!actor) return json(401, { authenticated: false });
    this.actor = actor;
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    try {
      const result = this.route(method, path, url.searchParams, body as Record<string, unknown>);
      return json(result.status ?? 200, result.body);
    } catch (error) {
      if (!(error instanceof HttpError)) throw error;
      return json(error.status, { error: error.message, ...(error.code && { code: error.code }) });
    }
  };

  private route(
    method: string,
    path: string,
    q: URLSearchParams,
    body: Record<string, unknown> = {},
  ): { status?: number; body: unknown } {
    const seg = path.split("/").filter(Boolean).map(decodeURIComponent);
    const r = `${method} /${seg.map((s, i) => (i > 0 && /^\d+$/.test(s) ? ":n" : s)).join("/")}`;
    const n = Number(seg.find((s, i) => i > 0 && /^\d+$/.test(s)));
    // The caller's projects and teams (itsaplan's `GET /projects`, `GET /teams`; fields read).
    if (r === "GET /projects") {
      const { key, name } = this.project.project as { key: string; name?: string };
      return {
        body: [{ key, ref: `team.${key}`, name: name ?? key, teamName: "Team", archivedAt: null }],
      };
    }
    if (r === "GET /teams") return { body: [{ id: 1, name: "Team", ref: "team", role: "agent" }] };
    if (seg[0] === "projects" && seg[1] !== this.projectKey) {
      throw new HttpError(404, "Project not found");
    }
    switch (r) {
      case "GET /me": {
        const me = fixture<{ user: object }>("me.json");
        return { body: { ...me, user: { ...me.user, ...this.meUser() } } };
      }
      case "GET /sync/rev":
        return { body: { revs: this.revs(q.get("scopes") ?? "") } };
      case `GET /projects/${this.projectKey}`:
        return { body: this.project };
      case `GET /projects/${this.projectKey}/issues`:
        return { body: this.list(q) };
      case `GET /projects/${this.projectKey}/issues/archived`:
        return {
          body: this.sorted((i) => i.archivedAt !== null)
            .sort((a, b) => (b.archivedAt ?? "").localeCompare(a.archivedAt ?? ""))
            .map((i) => this.detail(i)),
        };
      case `GET /projects/${this.projectKey}/issues/:n`:
        return { body: this.detail(this.byNumber(n) ?? notFound("Issue")) };
      case `POST /projects/${this.projectKey}/issues`:
        return { status: 201, body: this.detail(this.create(body)) };
      case `POST /projects/${this.projectKey}/labels`:
        return { status: 201, body: this.createLabel(String(body.name ?? "")) };
      case "GET /issues/:n":
        return { body: this.detail(this.mustIssue(n)) };
      case "PATCH /issues/:n":
        return { body: this.detail(this.update(this.mustIssue(n), body)) };
      case "GET /issues/:n/feed":
        return { body: this.feed(this.mustIssue(n).id, q) };
      case "GET /issues/:n/feed/counts":
        return { body: this.counts(this.mustIssue(n).id) };
      case "POST /issues/:n/comments": {
        const entry = this.log(this.mustIssue(n).id, "comment", this.actor, String(body.body));
        return { status: 201, body: entryJson(entry) };
      }
      case "POST /agent-runs/claim": {
        if (this.actor.kind !== "agent") {
          throw new HttpError(403, "Only an agent key can drain an agent feed");
        }
        if (this.invocationUrl) {
          throw new HttpError(409, "This agent receives its work at its invocation URL");
        }
        return { body: { run: this.runQueue.shift() ?? null } };
      }
      case "POST /agent-chats/claim": {
        if (this.actor.kind !== "agent") {
          throw new HttpError(403, "Only an agent key can drain an agent feed");
        }
        if (this.invocationUrl) {
          throw new HttpError(409, "This agent receives its work at its invocation URL");
        }
        return { body: { message: this.chatQueue.shift() ?? null } };
      }
      case "POST /agent-chats/:n/events": {
        if (this.canceledChats.has(n)) return { body: { canceled: true } };
        this.openChat(n);
        const events = this.chatEvents.get(n) ?? [];
        events.push(...(body.events as Array<Record<string, unknown>>));
        this.chatEvents.set(n, events);
        return { body: { canceled: false } };
      }
      case "POST /agent-chats/:n/heartbeat":
        if (!this.canceledChats.has(n)) this.openChat(n);
        this.chatHeartbeats.push(n);
        return { body: { canceled: this.canceledChats.has(n) } };
      case "POST /agent-chats/:n/result": {
        if (this.chatResults.some((r) => r.messageId === n)) {
          throw new HttpError(404, "Message not found");
        }
        this.chatResults.push({ messageId: n, ...body });
        return { status: 204, body: null };
      }
      case "POST /agent-runs/:n/result": {
        if (this.runResults.some((r) => r.runId === n)) throw new HttpError(404, "Run not found");
        this.runResults.push({ runId: n, ...body });
        return { status: 204, body: null };
      }
      case "POST /agent-runs/:n/heartbeat":
        if (!this.canceledRuns.has(n) && this.runFinished(n)) {
          throw new HttpError(404, "Run not found");
        }
        this.heartbeats.push({ runId: n, attempt: body.attempt });
        return { body: { canceled: this.canceledRuns.has(n) } };
      case "POST /agent-runs/:n/events": {
        // itsaplan `run-events.ts`: ordered and idempotent from `offset`, one trace per attempt.
        const trace = this.traces.get(`${n}#${body.attempt}`) ?? [];
        this.traces.set(`${n}#${body.attempt}`, trace);
        const offset = Number(body.offset);
        if (this.canceledRuns.has(n)) {
          return { body: { nextOffset: offset, truncated: false, canceled: true } };
        }
        if (this.runFinished(n)) throw new HttpError(404, "Active run attempt not found");
        if (offset > trace.length) throw new HttpError(409, "Unexpected trace offset");
        const events = body.events as Array<Record<string, unknown>>;
        trace.push(...events.slice(trace.length - offset));
        // A replayed batch answers the stored trace's length, not its own end.
        return { body: { nextOffset: trace.length, truncated: false, canceled: false } };
      }
      case "POST /issues/:n/links":
        return { status: 201, body: this.link(this.mustIssue(n).id, body) };
      case "POST /issues/:n/checklists": {
        const list = { id: this.id(), issueId: this.mustIssue(n).id, title: String(body.title) };
        this.checklists.push({ ...list, items: [] });
        this.bump(list.issueId);
        return { status: 201, body: list };
      }
      case "POST /checklists/:n/items/batch":
        return { status: 201, body: this.addItems(n, body) };
      case "PATCH /checklists/items/:n":
        return { body: this.patchItem(n, body) };
      case `GET /projects/${this.projectKey}/documents/for-issue/:n`:
        return {
          body: this.documents
            .filter((d) => d.issueIds.includes(this.mustIssue(n).id))
            .map((d) => ({
              documentId: d.id,
              title: d.title,
              icon: null,
              isPrivate: false,
              archived: d.archived,
              createdAt: "2026-12-01T00:00:00.000Z",
            })),
        };
      case `GET /projects/${this.projectKey}/documents/:n`: {
        const d = this.documents.find((x) => x.id === n) ?? notFound("Document");
        const { id, title, content, metadata, version } = d;
        return { body: { id, title, content, metadata, version } };
      }
      case `PATCH /projects/${this.projectKey}/documents/:n`: {
        const d = this.documents.find((x) => x.id === n) ?? notFound("Document");
        if (d.locked || body.version !== d.version) throw new HttpError(409, "Document changed");
        d.title = String(body.title ?? d.title);
        d.content = String(body.content ?? d.content);
        if (body.metadata !== undefined) d.metadata = body.metadata as Record<string, unknown>;
        d.version += 1;
        return { body: { id: d.id, title: d.title, content: d.content, version: d.version } };
      }
      case `POST /projects/${this.projectKey}/documents`: {
        const d = this.addDocument(String(body.title ?? ""), String(body.content ?? ""));
        d.metadata = (body.metadata as Record<string, unknown> | undefined) ?? {};
        return { status: 201, body: d };
      }
      case `POST /projects/${this.projectKey}/documents/:n/issues`: {
        const d = this.documents.find((x) => x.id === n) ?? notFound("Document");
        d.issueIds.push(this.mustIssue(Number(body.issueId)).id);
        return { status: 201, body: {} };
      }
      case `GET /projects/${this.projectKey}/cycles`:
        if (this.cyclesDenied) throw new HttpError(403, this.cyclesDenied);
        return {
          body: this.cycles.map((c) => ({
            ...c,
            projectId: this.project.project.id,
            goal: "",
            completedAt: null,
            status: "active",
            createdAt: "2026-12-01T00:00:00.000Z",
            updatedAt: "2026-12-01T00:00:00.000Z",
            progress: { completed: 0, canceled: 0, total: 0 },
          })),
        };
      default:
        throw new HttpError(404, "Not found");
    }
  }

  /** A run with a result is no longer leased: itsaplan answers 404 to its heartbeats and events. */
  private runFinished(runId: number): boolean {
    return this.runResults.some((r) => r.runId === runId);
  }

  /** A chat answer with a result is no longer leased: 404, as itsaplan answers. */
  private openChat(messageId: number): void {
    if (this.chatResults.some((r) => r.messageId === messageId)) {
      throw new HttpError(404, "Message not found");
    }
  }

  private revs(scopes: string): Record<string, string> {
    const revs: Record<string, string> = {};
    const list = scopes.split(",").filter(Boolean);
    if (list.length > 20) throw new HttpError(400, "At most 20 scopes");
    for (const scope of list) {
      const [kind, id] = scope.split(":");
      if (!/^\d+$/.test(id ?? "")) throw new HttpError(400, "Unknown scope");
      if (kind === "issue") {
        revs[scope] = `${this.issueRev.get(Number(id)) ?? 0}`;
        continue;
      }
      if (kind !== "board") throw new HttpError(400, "Unknown scope");
      // A valid scope with no rev row yet (another project here) reads "0".
      revs[scope] = Number(id) === this.project.project.id && this.rev > 0 ? `${this.rev}` : "0";
    }
    return revs;
  }

  private list(q: URLSearchParams): unknown[] {
    const limit = Number(q.get("limit") ?? 50);
    if (!(limit >= 1 && limit <= 500)) throw new HttpError(400, "limit must be 1-500");
    const from = q.get("updatedFrom");
    const archived = q.get("includeArchived") === "true";
    if (q.get("sort") !== "updated" || (q.get("dir") ?? "asc") !== "asc") {
      throw new Error("the fake lists only sort=updated&dir=asc");
    }
    return this.sorted((i) => (archived || i.archivedAt === null) && (!from || i.updatedAt >= from))
      .slice(0, limit)
      .map((i) => this.row(i));
  }

  private sorted(keep: (issue: FakeIssue) => boolean): FakeIssue[] {
    return [...this.issues.values()]
      .filter(keep)
      .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt) || a.id - b.id);
  }

  private create(body: Record<string, unknown>): FakeIssue {
    const columnId = Number(body.columnId);
    if (!this.project.columns.some((c) => c.id === columnId)) {
      throw new HttpError(400, "Column not found");
    }
    const labelIds = (body.labelIds as number[] | undefined) ?? [];
    if (labelIds.some((id) => !this.project.labels.some((l) => l.id === id))) {
      throw new HttpError(400, "Label not found");
    }
    const now = this.tick();
    const issue: FakeIssue = {
      id: this.id(),
      sequenceNumber: this.nextNumber(),
      title: String(body.title ?? ""),
      description: typeof body.description === "string" ? body.description : null,
      columnId,
      typeId: typeof body.typeId === "number" ? body.typeId : null,
      labelIds,
      parentId: typeof body.parentId === "number" ? body.parentId : null,
      cycleId: typeof body.cycleId === "number" ? body.cycleId : null,
      priority: null,
      assigneeUserId: null,
      delegateUserId: null,
      initiative: null,
      createdAt: now,
      updatedAt: now,
      statusSince: now,
      archivedAt: null,
    };
    if (!issue.title) throw new HttpError(400, "title is required");
    this.issues.set(issue.id, issue);
    this.log(issue.id, "activity", this.actor, null, "created");
    this.bump(issue.id);
    return issue;
  }

  private update(issue: FakeIssue, body: Record<string, unknown>): FakeIssue {
    if (typeof body.columnId === "number" && body.columnId !== issue.columnId) {
      const target = this.project.columns.find((c) => c.id === body.columnId);
      if (!target) throw new HttpError(400, "Column not found");
      const open = this.checklists
        .filter((c) => c.issueId === issue.id)
        .flatMap((c) => c.items.filter((i) => !i.done));
      if (target.stateType === "completed" && open.length > 0) {
        if (this.project.project.requireClosedChecklists) {
          throw new HttpError(
            409,
            `Close the checklist items first: ${open.map((i) => i.content).join("; ")}`,
            "checklist_open",
          );
        }
      }
      issue.columnId = target.id;
      issue.statusSince = this.tick();
    }
    if (Array.isArray(body.labelIds)) issue.labelIds = body.labelIds as number[];
    if (typeof body.title === "string") issue.title = body.title;
    this.touch(issue.id);
    return issue;
  }

  private createLabel(name: string) {
    if (!name) throw new HttpError(400, "name is required");
    if (this.project.labels.some((l) => l.name.toLowerCase() === name.toLowerCase())) {
      throw new HttpError(409, "A label with this name already exists.");
    }
    const id = this.label(name);
    return this.project.labels.find((l) => l.id === id);
  }

  private link(source: number, body: Record<string, unknown>) {
    const target = this.mustIssue(Number(body.targetIssueId)).id;
    const posted = String(body.kind);
    // itsaplan stores `blocked_by` / `duplicated_by` as `blocks` / `duplicates` the other way
    // round, and reports them so (an inward `blocks` on the blocked issue).
    const inverse: Record<string, string> = { blocked_by: "blocks", duplicated_by: "duplicates" };
    const kind = inverse[posted] ?? posted;
    const [from, to] = inverse[posted] ? [target, source] : [source, target];
    if (
      this.links.some((l) => (l.from === from && l.to === to) || (l.from === to && l.to === from))
    ) {
      throw new HttpError(409, "These issues are already linked");
    }
    const link = { id: this.id(), from, to, kind };
    this.links.push(link);
    // itsaplan's trigger moves the posting issue's marker only.
    this.bump(source);
    return link;
  }

  private addItems(checklistId: number, body: Record<string, unknown>) {
    const list = this.checklists.find((c) => c.id === checklistId) ?? notFound("Checklist");
    const items = (body.items as Array<{ content: string }> | undefined) ?? [];
    if (items.length < 1 || items.length > 100) throw new HttpError(422, "1-100 items");
    const added = items.map((i) => ({ id: this.id(), content: i.content, done: false }));
    list.items.push(...added);
    this.bump(list.issueId);
    return added;
  }

  private patchItem(itemId: number, body: Record<string, unknown>) {
    const list = this.checklists.find((c) => c.items.some((i) => i.id === itemId));
    const item = list?.items.find((i) => i.id === itemId);
    if (!list || !item) return notFound("Checklist item");
    if (typeof body.done === "boolean") item.done = body.done;
    if (typeof body.content === "string") item.content = body.content;
    this.bump(list.issueId);
    return { ...item, position: 1000 };
  }

  /** Keyset paging like itsaplan's: `nextCursor` is `{ts, id}` of the last item, null at the end. */
  private feed(issueId: number, q: URLSearchParams) {
    const filter = q.get("filter");
    const asc = q.get("order") === "asc";
    const limit = Number(q.get("limit") ?? 25);
    if (!(limit >= 1 && limit <= 100)) throw new HttpError(400, "limit must be 1-100");
    const cursor = q.get("cursor");
    const after = cursor ? (JSON.parse(cursor) as { ts: string; id: number }) : null;
    const key = (e: FakeEntry) => `${e.createdAt}|${String(e.id).padStart(12, "0")}`;
    const at = after ? `${after.ts}|${String(after.id).padStart(12, "0")}` : null;
    const entries = this.entries
      .filter((e) => e.issueId === issueId)
      .filter((e) => (filter === "comments" ? e.kind === "comment" : true))
      .filter((e) => (filter === "history" ? e.kind === "activity" : true))
      .sort((a, b) => (asc ? 1 : -1) * key(a).localeCompare(key(b)))
      .filter((e) => !at || (asc ? key(e) > at : key(e) < at));
    const items = entries.slice(0, limit);
    const last = items.at(-1);
    const more = entries.length > limit && last;
    return {
      items: items.map(entryJson),
      nextCursor: more ? { ts: last.createdAt, id: last.id } : null,
    };
  }

  private counts(issueId: number) {
    const mine = this.entries.filter((e) => e.issueId === issueId);
    return {
      comments: mine.filter((e) => e.kind === "comment").length,
      worklog: 0,
      history: mine.filter((e) => e.kind === "activity").length,
    };
  }

  private row(issue: FakeIssue) {
    const { description: _, archivedAt, initiative, ...rest } = issue;
    const parent = issue.parentId === null ? null : this.mustIssue(issue.parentId);
    return {
      ...rest,
      identifier: this.identifier(issue),
      archived: archivedAt !== null,
      initiativeId: initiative?.id ?? null,
      parent: parent && { id: parent.id, identifier: this.identifier(parent), title: parent.title },
      position: issue.sequenceNumber * 1000,
    };
  }

  private detail(issue: FakeIssue) {
    const linked = (id: number) => {
      const other = this.mustIssue(id);
      return {
        id,
        sequenceNumber: other.sequenceNumber,
        identifier: this.identifier(other),
        title: other.title,
        columnId: other.columnId,
        typeId: other.typeId,
        archived: other.archivedAt !== null,
      };
    };
    const cycle = this.cycles.find((c) => c.id === issue.cycleId);
    return {
      ...issue,
      projectId: this.project.project.id,
      identifier: this.identifier(issue),
      cycle: cycle ? { id: cycle.id, name: cycle.name, status: "active" } : null,
      links: this.links
        .filter((l) => l.from === issue.id || l.to === issue.id)
        .map((l) => ({
          id: l.id,
          kind: l.kind,
          direction: l.from === issue.id ? "outward" : "inward",
          issue: linked(l.from === issue.id ? l.to : l.from),
        })),
      parent: issue.parentId === null ? null : linked(issue.parentId),
      ancestors: this.ancestorsOf(issue).map((i) => linked(i.id)),
      subtasks: [...this.issues.values()]
        .filter((i) => i.parentId === issue.id)
        .map((i) => linked(i.id)),
      checklists: this.checklists.filter((c) => c.issueId === issue.id),
    };
  }

  /** From the top level down to the parent, as itsaplan lists them. */
  private ancestorsOf(issue: FakeIssue): FakeIssue[] {
    const up: FakeIssue[] = [];
    for (let at = issue.parentId; at !== null; at = this.mustIssue(at).parentId) {
      up.unshift(this.mustIssue(at));
    }
    return up;
  }

  private meUser() {
    return { id: this.actor.userId, name: this.actor.name, username: this.actor.username };
  }

  private identifier(issue: FakeIssue): string {
    return `${this.projectKey}-${issue.sequenceNumber}`;
  }

  private log(
    issueId: number,
    kind: FakeEntry["kind"],
    actor: FakeUser,
    body: string | null,
    action: string | null = null,
  ): FakeEntry {
    const entry: FakeEntry = {
      id: this.id(),
      issueId,
      kind,
      action,
      actorUserId: actor.userId,
      actorName: actor.name,
      body,
      createdAt: this.tick(),
    };
    this.entries.push(entry);
    return entry;
  }

  private mustIssue(id: number): FakeIssue {
    return this.issues.get(id) ?? notFound("Issue");
  }

  private nextNumber(): number {
    return Math.max(0, ...[...this.issues.values()].map((i) => i.sequenceNumber)) + 1;
  }

  /** The board marker moves; so does the issue's own when one is named. */
  private bump(issueId?: number): void {
    this.rev += 1;
    if (issueId !== undefined) this.issueRev.set(issueId, (this.issueRev.get(issueId) ?? 0) + 1);
  }

  private id(): number {
    return this.nextId++;
  }

  /** A strictly later time on every call, so ordering by time is deterministic. */
  private tick(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }
}

/** The base URL tests give the fake (any origin works: requests never leave the process). */
export const FAKE_ITSAPLAN_URL = "https://plan.test";

/** A project's tracker config for the fake: CodeDen writes as the fake's viewer. */
export function itsaplanTracker(
  fake: FakeItsaplan,
  missingLabels: "create" | "skip" = "create",
): NonNullable<ProjectTracker> {
  return {
    kind: "itsaplan",
    baseUrl: FAKE_ITSAPLAN_URL,
    projectKey: fake.projectKey,
    identity: {
      itsaplanUserId: fake.viewer.userId,
      username: fake.viewer.username,
      actsAs: "pm",
    },
    missingLabels,
  };
}

/** A CodeDen project tracking the fake's project (the fields the adapter reads). */
export function itsaplanProject(fake: FakeItsaplan): Project {
  return { id: "p-itsaplan", name: "Plan", tracker: itsaplanTracker(fake) } as Project;
}

function entryJson(entry: FakeEntry) {
  return { ...entry, replyToId: null, payload: {}, editedAt: null, reactions: [] };
}

function notFound(what: string): never {
  throw new HttpError(404, `${what} not found`);
}

function json(status: number, body: unknown): Response {
  if (status === 204) return new Response(null, { status });
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}
