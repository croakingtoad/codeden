import type {
  GithubAuthorAssociation,
  Project,
  TrackerComment,
  TrackerIssue,
  TrackerKind,
  TrackerPhase,
  TrackerStatus,
} from "@codeden/contracts";
import { notFound } from "../../errors";
import type {
  Commenter,
  CreateTrackerIssue,
  IssueAuthor,
  IssueLinks,
  IssueTracker,
  LabelChange,
  LabelResult,
  SetStatusOptions,
  TrackerCapabilities,
  TrackerChecklistItem,
  TrackerCursor,
  TrackerIssueFull,
  TrackerLink,
  TrackerRef,
  TrackerStateType,
  TrackerSyncResult,
} from "../types";
import { TrackerChecklistOpenError } from "../types";

/** Every lifecycle capability: what a full tracker (itsaplan) offers. */
export const TEST_TRACKER_CAPABILITIES: TrackerCapabilities = {
  labels: true,
  createLabels: true,
  stateReasons: true,
  issueTypes: true,
  hierarchy: 2,
  phases: true,
  dependencies: true,
  checklists: true,
  priority: true,
  conditionalPolling: true,
  nativePrLinking: false,
  runnerClaim: false,
  statusColumns: true,
  relations: true,
};

export interface TestTrackerOptions {
  /** The kind it stands in for; default `itsaplan`. */
  kind?: TrackerKind;
  /** The issue key prefix (`TT` makes `TT-1`). */
  prefix?: string;
  capabilities?: Partial<TrackerCapabilities>;
  /** The account CodeDen writes as. */
  login?: string;
  /** Refuse to complete an issue with open checklist items, as itsaplan does (FR-W2). */
  refuseOpenChecklist?: boolean;
}

interface Person {
  login: string;
  association: GithubAuthorAssociation;
}

interface StoredIssue {
  issue: TrackerIssue;
  author: Person;
  comments: Array<TrackerComment & { by: Person }>;
  checklistItems: TrackerChecklistItem[];
  links: TrackerLink[];
  /** The kind of status column it sits in. */
  stateType: TrackerStateType;
  /** The revision of the last change, for `sync`. */
  rev: number;
}

interface ProjectState {
  issues: Map<number, StoredIssue>;
  labels: Set<string>;
  phases: TrackerPhase[];
}

/**
 * An in-memory tracker for tests: it passes the tracker contract suite and supports hierarchy,
 * phases, dependencies and checklists, so code that reads `capabilities` can be tested without a
 * real tracker. `seed`, `touch`, `addComment`, `defineLabel` and `addPhase` change it from
 * outside, the way people working in the tracker would.
 */
export class TestTracker implements IssueTracker {
  readonly kind: TrackerKind;
  readonly capabilities: TrackerCapabilities;
  private readonly prefix: string;
  private readonly me: Person;
  private readonly refuseOpenChecklist: boolean;
  private readonly projects = new Map<string, ProjectState>();
  private rev = 0;
  private nextCommentId = 1;
  private clock = Date.parse("2026-11-01T00:00:00Z");

  constructor(opts: TestTrackerOptions = {}) {
    this.kind = opts.kind ?? "itsaplan";
    this.prefix = opts.prefix ?? "TT";
    this.capabilities = { ...TEST_TRACKER_CAPABILITIES, ...opts.capabilities };
    this.me = { login: opts.login ?? "codeden", association: "member" };
    this.refuseOpenChecklist = opts.refuseOpenChecklist ?? false;
    // A capability that is off has no method, as the tracker contract expects.
    const optional = this as Partial<
      Pick<IssueTracker, "listPhases" | "setChecklistItem" | "link">
    >;
    if (!this.capabilities.phases) optional.listPhases = undefined;
    if (!this.capabilities.checklists) optional.setChecklistItem = undefined;
    if (!this.capabilities.dependencies) optional.link = undefined;
  }

  // Changes from outside CodeDen.

  /** An issue someone opened in the tracker. */
  seed(
    project: Pick<Project, "id">,
    issue: {
      title: string;
      body?: string;
      labels?: string[];
      author?: string;
      /** The column it starts in; default `unstarted` (Todo). */
      stateType?: TrackerStateType;
      /** Its open checklist items. */
      checklist?: string[];
    },
  ): TrackerRef {
    const author = { login: issue.author ?? "octo", association: "contributor" as const };
    const stored = this.insert(project.id, author, {
      title: issue.title,
      body: issue.body ?? "",
      labels: issue.labels ?? [],
    });
    const ref = { number: stored.issue.number, key: stored.issue.key };
    if (!issue.stateType && !issue.checklist) return ref;
    this.change(project.id, ref, (s) => {
      setState(s, issue.stateType ?? "unstarted", this.tick());
      s.checklistItems = (issue.checklist ?? []).map((text, i) => ({
        id: String(i + 1),
        text,
        done: false,
      }));
    });
    return ref;
  }

  /** The kind of status column the issue sits in. */
  stateTypeOf(project: Pick<Project, "id">, ref: TrackerRef): TrackerStateType {
    return this.stored(project.id, ref).stateType;
  }

  /** Someone edits an issue's title (any change that `sync` should report). */
  touch(project: Pick<Project, "id">, ref: TrackerRef, title?: string): void {
    this.change(project.id, ref, (s) => {
      s.issue.title = title ?? `${s.issue.title} (edited)`;
    });
  }

  addComment(project: Pick<Project, "id">, ref: TrackerRef, author: string, body: string): void {
    this.addCommentAs(project.id, ref, { login: author, association: "none" }, body);
  }

  defineLabel(project: Pick<Project, "id">, name: string): void {
    this.state(project.id).labels.add(name);
  }

  addPhase(project: Pick<Project, "id">, phase: TrackerPhase): void {
    this.state(project.id).phases.push(phase);
  }

  // sync

  async sync(project: Project, cursor: TrackerCursor): Promise<TrackerSyncResult> {
    const since = cursor === null ? -1 : Number(cursor);
    const issues = [...this.state(project.id).issues.values()]
      .filter((s) => s.rev > since)
      .map((s) => ({ ...s.issue }));
    if (cursor !== null && issues.length === 0) return { issues, cursor, changed: false };
    return { issues, cursor: String(this.rev), changed: true };
  }

  async newComments(project: Project, ref: TrackerRef, sinceCount: number) {
    return this.stored(project.id, ref)
      .comments.slice(sinceCount)
      .map(({ by: _, ...c }) => c);
  }

  // reads

  async viewerLogin(_project: Project): Promise<string | null> {
    return this.me.login;
  }

  async getIssue(project: Project, ref: TrackerRef): Promise<TrackerIssueFull> {
    const s = this.stored(project.id, ref);
    const children = [...this.state(project.id).issues.values()]
      .filter((c) => c.issue.parentKey === s.issue.key)
      .map(({ issue: { number, key } }) => ({ number, key }));
    return {
      ...s.issue,
      recentComments: s.comments.slice(-20).map(({ by: _, ...c }) => c),
      children,
      links: [...s.links],
      checklistItems: s.checklistItems.map((i) => ({ ...i })),
      documents: [],
    };
  }

  async issueAuthor(project: Project, ref: TrackerRef): Promise<IssueAuthor> {
    return { ...this.stored(project.id, ref).author };
  }

  async commenters(project: Project, ref: TrackerRef): Promise<Commenter[]> {
    return this.stored(project.id, ref).comments.map((c) => ({ ...c.by }));
  }

  async listPhases(project: Project): Promise<TrackerPhase[]> {
    return [...this.state(project.id).phases];
  }

  // writes

  async createIssue(project: Project, req: CreateTrackerIssue): Promise<TrackerIssue> {
    const state = this.state(project.id);
    const phase = req.phase ? (state.phases.find((p) => p.id === req.phase) ?? null) : null;
    if (req.phase && !phase) throw notFound(`no phase ${req.phase}`);
    const parent = req.parent ? this.byKey(project.id, req.parent) : null;
    const labels = this.capabilities.createLabels
      ? req.labels
      : req.labels.filter((l) => state.labels.has(l));
    const created = this.insert(project.id, this.me, {
      title: req.title,
      body: req.body,
      labels,
      type: req.type ?? null,
      parentKey: parent?.issue.key ?? null,
      phase,
      blockedBy: req.blockedBy ?? [],
    });
    created.checklistItems = (req.checklist ?? []).map((text, i) => ({
      id: String(i + 1),
      text,
      done: false,
    }));
    created.links = (req.blockedBy ?? []).map((key) => ({ kind: "blocked_by", key }));
    for (const key of req.blockedBy ?? []) {
      // Through `change`, so the blocker's revision moves and `sync` reports it.
      this.change(project.id, this.byKey(project.id, key).issue, (s) =>
        s.links.push({ kind: "blocks", key: created.issue.key }),
      );
    }
    this.refresh(project.id, created);
    if (parent) this.refresh(project.id, parent);
    return { ...created.issue };
  }

  async comment(project: Project, ref: TrackerRef, body: string) {
    const c = this.addCommentAs(project.id, ref, this.me, body);
    return { id: String(c.id), url: c.url };
  }

  async setLabels(
    project: Project,
    ref: TrackerRef,
    change: LabelChange,
    opts: { missing: "create" | "skip" },
  ): Promise<LabelResult> {
    const known = this.state(project.id).labels;
    const create = opts.missing === "create" && this.capabilities.createLabels;
    const added = change.add.filter((l) => create || known.has(l));
    const skipped = change.add.filter((l) => !added.includes(l));
    this.change(project.id, ref, (s) => {
      for (const l of added) known.add(l);
      const labels = new Set([...s.issue.labels, ...added]);
      for (const l of change.remove) labels.delete(l);
      s.issue.labels = [...labels];
    });
    return { added, removed: change.remove, skipped };
  }

  async setStatus(
    project: Project,
    ref: TrackerRef,
    status: TrackerStatus,
    opts: SetStatusOptions = {},
  ): Promise<boolean> {
    const s = this.stored(project.id, ref);
    if (s.stateType === status) return false;
    if (opts.onlyFrom && !opts.onlyFrom.includes(s.stateType)) return false;
    if (
      status === "completed" &&
      this.refuseOpenChecklist &&
      s.checklistItems.some((i) => !i.done)
    ) {
      throw new TrackerChecklistOpenError(ref.key, `${ref.key} has open checklist items`);
    }
    this.change(project.id, ref, (stored) => setState(stored, status, this.tick()));
    return true;
  }

  async setChecklistItem(project: Project, ref: TrackerRef, itemId: string, done: boolean) {
    this.change(project.id, ref, (s) => {
      const item = s.checklistItems.find((i) => i.id === itemId);
      if (!item) throw notFound(`no checklist item ${itemId} on ${ref.key}`);
      item.done = done;
    });
  }

  async link(project: Project, ref: TrackerRef, links: IssueLinks): Promise<void> {
    const add = (other: TrackerRef, kind: TrackerLink["kind"], back: TrackerLink["kind"]) => {
      this.change(project.id, ref, (s) => s.links.push({ kind, key: other.key }));
      this.change(project.id, other, (s) => s.links.push({ kind: back, key: ref.key }));
    };
    for (const other of links.blocks ?? []) add(other, "blocks", "blocked_by");
    for (const other of links.relates ?? []) add(other, "relates", "relates");
    if (links.duplicates) add(links.duplicates, "duplicates", "relates");
  }

  // linkage

  issueUrl(_project: Project, ref: TrackerRef): string {
    return `https://tracker.test/issues/${ref.key}`;
  }

  closingKeywordFor(ref: TrackerRef): string {
    return `Fixes ${ref.key}`;
  }

  parseClosingRefs(text: string): string[] {
    const keyword = new RegExp(
      `\\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?):?\\s+(${this.prefix}-\\d+)\\b`,
      "gi",
    );
    return [...new Set([...text.matchAll(keyword)].map((m) => (m[1] ?? "").toUpperCase()))];
  }

  // internals

  private state(projectId: string): ProjectState {
    let state = this.projects.get(projectId);
    if (!state) {
      state = { issues: new Map(), labels: new Set(), phases: [] };
      this.projects.set(projectId, state);
    }
    return state;
  }

  private stored(projectId: string, ref: TrackerRef): StoredIssue {
    const s = this.state(projectId).issues.get(ref.number);
    if (!s) throw notFound(`no issue ${ref.key}`);
    return s;
  }

  private byKey(projectId: string, key: string): StoredIssue {
    const s = [...this.state(projectId).issues.values()].find((i) => i.issue.key === key);
    if (!s) throw notFound(`no issue ${key}`);
    return s;
  }

  private insert(
    projectId: string,
    author: Person,
    fields: Pick<TrackerIssue, "title" | "body" | "labels"> & Partial<TrackerIssue>,
  ): StoredIssue {
    const state = this.state(projectId);
    const number = state.issues.size + 1;
    const key = `${this.prefix}-${number}`;
    const now = this.tick();
    for (const l of fields.labels) state.labels.add(l);
    const stored: StoredIssue = {
      issue: {
        projectId,
        tracker: this.kind,
        number,
        key,
        externalId: String(1000 + number),
        url: `https://tracker.test/issues/${key}`,
        state: "open",
        author: author.login,
        comments: 0,
        createdAt: now,
        updatedAt: now,
        closedAt: null,
        stateReason: null,
        sessionIds: [],
        statusName: "Todo",
        stateType: "unstarted",
        ...fields,
      },
      author,
      comments: [],
      checklistItems: [],
      links: [],
      stateType: "unstarted",
      rev: ++this.rev,
    };
    state.issues.set(number, stored);
    return stored;
  }

  private addCommentAs(projectId: string, ref: TrackerRef, by: Person, body: string) {
    const id = this.nextCommentId++;
    const comment = {
      id,
      author: by.login,
      body,
      createdAt: this.tick(),
      url: `https://tracker.test/issues/${ref.key}#comment-${id}`,
      by,
    };
    this.change(projectId, ref, (s) => s.comments.push(comment));
    return comment;
  }

  /** Apply a change to an issue, then bump its revision and its derived fields. */
  private change(projectId: string, ref: TrackerRef, apply: (s: StoredIssue) => void): void {
    const s = this.stored(projectId, ref);
    apply(s);
    this.refresh(projectId, s);
    // A parent counts its open children.
    if (s.issue.parentKey) this.refresh(projectId, this.byKey(projectId, s.issue.parentKey));
  }

  private refresh(projectId: string, s: StoredIssue): void {
    const children = [...this.state(projectId).issues.values()].filter(
      (c) => c.issue.parentKey === s.issue.key,
    );
    const done = s.checklistItems.filter((i) => i.done).length;
    Object.assign(s.issue, {
      comments: s.comments.length,
      childCount: children.length,
      openChildCount: children.filter((c) => c.issue.state === "open").length,
      blockedBy: s.links.filter((l) => l.kind === "blocked_by").map((l) => l.key),
      checklist: s.checklistItems.length ? { done, total: s.checklistItems.length } : null,
      updatedAt: this.tick(),
    });
    s.rev = ++this.rev;
  }

  private tick(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }
}

const STATUS_NAMES: Record<TrackerStateType, string> = {
  backlog: "Backlog",
  unstarted: "Todo",
  started: "In progress",
  completed: "Done",
  canceled: "Canceled",
};

/** Put the issue in a column of the stateType, with the open/closed state that goes with it. */
function setState(s: StoredIssue, stateType: TrackerStateType, at: string): void {
  const open = stateType !== "completed" && stateType !== "canceled";
  s.stateType = stateType;
  s.issue.state = open ? "open" : "closed";
  s.issue.closedAt = open ? null : at;
  s.issue.stateReason = open ? null : stateType === "completed" ? "completed" : "not_planned";
  s.issue.statusName = STATUS_NAMES[stateType];
  s.issue.stateType = stateType;
}
