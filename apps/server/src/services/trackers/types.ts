import type {
  GithubAuthorAssociation,
  Project,
  TrackerCapabilities,
  TrackerComment,
  TrackerIssue,
  TrackerIssueDetails,
  TrackerIssueType,
  TrackerKind,
  TrackerPhase,
  TrackerStateType,
  TrackerStatus,
} from "@codeden/contracts";
import { ServiceError } from "../errors";

/**
 * The issue tracker seam (plan §4.1): one `IssueTracker` per tracker kind, resolved for a project
 * by the `TrackerRegistry`. Issue behaviour reads `capabilities`, never the tracker kind.
 */

/** Who opened an issue, fresh from the tracker. */
export interface IssueAuthor {
  login: string | null;
  /** Their relation to the repository (`owner`, `member` and `collaborator` have write access). */
  association: GithubAuthorAssociation;
}

/** Who wrote a comment or a review on an issue or pull request, fresh from the tracker. */
export type Commenter = IssueAuthor;

export type {
  /** What a tracker supports (contracts, so the web reads the same flags). */
  TrackerCapabilities,
  /** The kind of status column an issue sits in, whatever the tracker names the column. */
  TrackerStateType,
};

/** How `setStatus` moves an issue. */
export interface SetStatusOptions {
  /** Move only an issue that sits in a column of one of these stateTypes; leave any other. */
  onlyFrom?: readonly TrackerStateType[];
}

/**
 * The tracker refused to complete an issue because its checklist (acceptance criteria) has open
 * items (FR-W2). The caller leaves the issue where it is, comments and raises an inbox item; it
 * never forces the move.
 */
export class TrackerChecklistOpenError extends ServiceError {
  constructor(
    readonly key: string,
    message: string,
    code = "checklist_open",
  ) {
    super(409, code, message);
    this.name = "TrackerChecklistOpenError";
  }
}

/** An issue within a project's tracker: its per-project number and its key (`#12`, `CDEN-12`). */
export interface TrackerRef {
  number: number;
  key: string;
}

/** Where `sync` left off; opaque to everything but the tracker that wrote it. */
export type TrackerCursor = string | null;

export interface TrackerSyncResult {
  issues: TrackerIssue[];
  cursor: TrackerCursor;
  /** False when the tracker reported nothing new since `cursor`. */
  changed: boolean;
}

/** One checklist item (an acceptance criterion) on an issue. */
export interface TrackerChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

/** A link from one issue to another. */
export interface TrackerLink {
  kind: "blocks" | "blocked_by" | "relates" | "duplicates";
  key: string;
}

/** A document linked to an issue (PRD, spec, ADR). */
export interface TrackerDocument {
  title: string;
  url: string;
}

/** A linked document with its text, for an agent's brief (FR-L10). */
export interface LinkedDocument extends TrackerDocument {
  /** Markdown content. */
  content: string;
  /** Key of the issue it is linked to: the leaf or one of its ancestors. */
  issueKey: string;
}

/** An issue with its lifecycle detail, where the tracker has it. */
export type TrackerIssueFull = TrackerIssueDetails & {
  children?: TrackerRef[];
  links?: TrackerLink[];
  checklistItems?: TrackerChecklistItem[];
  documents?: TrackerDocument[];
};

/**
 * A new issue. The lifecycle fields are optional so later trackers never reopen the seam; a
 * tracker ignores what its capabilities say it lacks.
 */
export interface CreateTrackerIssue {
  title: string;
  body: string;
  labels: string[];
  type?: TrackerIssueType;
  /** Key of the parent issue (epic). */
  parent?: string;
  /** Id of the phase (`TrackerPhase.id`). */
  phase?: string;
  /** Keys of the issues this one waits for. */
  blockedBy?: string[];
  /** Acceptance criteria, one checklist item each. */
  checklist?: string[];
}

export interface LabelChange {
  add: string[];
  remove: string[];
}

export interface LabelResult {
  added: string[];
  removed: string[];
  /** Labels the project lacks and that were not created (`missing: "skip"`). */
  skipped: string[];
}

export interface IssueLinks {
  blocks?: TrackerRef[];
  relates?: TrackerRef[];
  duplicates?: TrackerRef;
}

/** The port every tracker adapter implements (plan §4.1). */
export interface IssueTracker {
  readonly kind: TrackerKind;
  readonly capabilities: TrackerCapabilities;

  // sync
  sync(project: Project, cursor: TrackerCursor): Promise<TrackerSyncResult>;
  /** Comments on an issue after the first `sinceCount`, oldest first. */
  newComments(project: Project, issue: TrackerRef, sinceCount: number): Promise<TrackerComment[]>;

  // reads
  /**
   * The login CodeDen writes as in this project's tracker (the author of the issues and comments
   * it creates); null when the tracker can't say right now. The factory always trusts it and
   * never acts on its own comments.
   */
  viewerLogin(project: Project): Promise<string | null>;
  getIssue(project: Project, ref: TrackerRef): Promise<TrackerIssueFull>;
  issueAuthor(project: Project, ref: TrackerRef): Promise<IssueAuthor>;
  commenters(project: Project, ref: TrackerRef): Promise<Commenter[]>;
  /** Cycles, milestones or sprints; present when `capabilities.phases`. */
  listPhases?(project: Project): Promise<TrackerPhase[]>;

  // writes
  createIssue(project: Project, issue: CreateTrackerIssue): Promise<TrackerIssue>;
  comment(project: Project, ref: TrackerRef, body: string): Promise<{ id: string; url: string }>;
  setLabels(
    project: Project,
    ref: TrackerRef,
    change: LabelChange,
    opts: { missing: "create" | "skip" },
  ): Promise<LabelResult>;
  /**
   * Move the issue to the status (by stateType, never by column name). Resolves true when it
   * moved, false when it already had the status or `onlyFrom` left it where it was, so a caller
   * comments only on a real move. Throws `TrackerChecklistOpenError` when the tracker refuses to
   * complete an issue with open checklist items.
   */
  setStatus(
    project: Project,
    ref: TrackerRef,
    status: TrackerStatus,
    opts?: SetStatusOptions,
  ): Promise<boolean>;
  /** Present when `capabilities.checklists`. */
  setChecklistItem?(
    project: Project,
    ref: TrackerRef,
    itemId: string,
    done: boolean,
  ): Promise<void>;
  /** Present when `capabilities.dependencies` or `capabilities.relations`. */
  link?(project: Project, ref: TrackerRef, links: IssueLinks): Promise<void>;
  /**
   * Present when `capabilities.documents`: the documents linked to the issue and to each of its
   * ancestors, the issue's first, then its parent's, up to the top; each document once.
   */
  linkedDocuments?(project: Project, ref: TrackerRef): Promise<LinkedDocument[]>;
  /**
   * Present when `capabilities.documents`: create a document and link it to the issue, or, with
   * `spec`, update in place the issue's linked document marked as the factory's spec for
   * it (never one a person wrote, whatever its title).
   */
  attachDocument?(
    project: Project,
    ref: TrackerRef,
    doc: { title: string; content: string; spec?: boolean },
  ): Promise<TrackerDocument>;

  // linkage
  /** Where a person opens the issue in the tracker, without asking it (no network). */
  issueUrl(project: Project, ref: TrackerRef): string;
  /** The PR-body line that closes the issue: `Fixes #12`, `Fixes CDEN-12`. */
  closingKeywordFor(ref: TrackerRef): string;
  /** Keys of the issues a PR body or commit message closes. */
  parseClosingRefs(text: string): string[];

  /**
   * Drop what the tracker keeps for projects no live project syncs any more (untracked,
   * switched, archived). Called on every scheduler tick, so cheap: no requests.
   */
  forgetUnused?(): void;
}
