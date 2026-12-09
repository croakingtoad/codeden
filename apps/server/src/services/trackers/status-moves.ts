import { AsyncLocalStorage } from "node:async_hooks";
import type {
  FactoryItem,
  IssueRef,
  Project,
  RawEventEnvelope,
  Session,
  TrackerStatus,
} from "@codeden/contracts";
import type { EventStore } from "../../events/store";
import { errorMessage } from "../errors";
import type { InboxService } from "../inbox-service";
import { type IssueKeys, issueRef } from "./refs";
import type { TrackerRegistry } from "./registry";
import { type RollupStore, rollupWork } from "./rollups";
import {
  type IssueTracker,
  type SetStatusOptions,
  TrackerChecklistOpenError,
  type TrackerRef,
  type TrackerStateType,
} from "./types";

export interface StatusMovesDeps {
  /** Session and factory events (`onEvents`), once `start` subscribes. */
  events?: Pick<EventStore, "subscribe">;
  trackers: Pick<TrackerRegistry, "forProject">;
  projects: { get(id: string): Project };
  /** The issue projection, for the keys of issues known by number. */
  store: IssueKeys;
  inbox: Pick<InboxService, "find" | "put">;
  /** The issue projection for parent rollups (FR-L6); without it parents don't follow children. */
  rollups?: RollupStore;
  log?: (message: string) => void;
}

/**
 * What a move did: `moved`; `unchanged` (it already had the status, or was not in a column it
 * moves from); `checklist_open` (the tracker refused to complete it: left as it was, commented,
 * inbox item raised); `no_columns` (the tracker has no status columns: GitHub Issues stay as
 * CodeDen left them).
 */
export type MoveOutcome = "moved" | "unchanged" | "checklist_open" | "no_columns";

/** `TrackerStatusMoves.serialize`: runs `fn` in the issue's status-move chain. */
export type IssueSerializer = <T>(
  projectId: string,
  number: number,
  fn: () => Promise<T>,
) => Promise<T>;

/** Where a start moves an issue from: a finished or canceled one is never reopened. */
const NOT_STARTED: readonly TrackerStateType[] = ["backlog", "unstarted"];

/** Factory stages whose issue is being worked on. */
const WORKING: ReadonlySet<FactoryItem["stage"]> = new Set(["building", "verifying", "watching"]);

/**
 * The automatic status moves of plan §5.2 (FR-W1, FR-W2, NFR-5), for trackers whose issues sit
 * in status columns (`capabilities.statusColumns`). Every move picks the column by stateType (the
 * adapter's `setStatus`) and is idempotent: a repeat moves nothing and comments nothing. A move to
 * completed that the tracker refuses for an open checklist is never forced.
 *
 * Triage and the merged-PR follow-up call `move` (or `serialize`) directly; session and factory
 * starts, give-ups and drops come in as events (`onEvents`). Every move of one issue runs in that
 * issue's chain, whichever way it came (NFR-5, CDEN-154): a give-up that read "started" can never
 * write "unstarted" over a merge's "completed".
 */
export class TrackerStatusMoves {
  /** The last factory stage acted on per item, so repeated item updates cost no tracker call. */
  private readonly factoryStages = new Map<string, FactoryItem["stage"]>();

  /** Per issue with moves pending, the last of them; dropped once it settles with none after. */
  private readonly queues = new Map<string, Promise<unknown>>();

  /** The issues whose chain the current step runs in: a move it makes runs at once. */
  private readonly held = new AsyncLocalStorage<ReadonlySet<string>>();

  private unsubscribe: (() => void) | null = null;

  constructor(private readonly deps: StatusMovesDeps) {}

  /** Follow session and factory events. */
  start(): void {
    this.unsubscribe ??= this.deps.events?.subscribe((events) => this.onEvents(events)) ?? null;
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** For tests and diagnostics: how many issues still have a move queued or running. */
  pendingIssues(): number {
    return this.queues.size;
  }

  /** The project's tracker when it moves issues through status columns; null otherwise. */
  columnsTracker(project: Project): IssueTracker | null {
    const tracker = this.deps.trackers.forProject(project);
    return tracker?.capabilities.statusColumns ? tracker : null;
  }

  /**
   * Move the issue, and post `comment` only when it really moved. `reason` opens the comment and
   * inbox item for a refused completion ("Resolved by #12"). Runs in the issue's chain.
   */
  move(
    project: Project,
    ref: TrackerRef,
    status: TrackerStatus,
    opts: SetStatusOptions & { comment?: string; reason?: string } = {},
  ): Promise<MoveOutcome> {
    return this.serialize(project.id, ref.number, () => this.moveNow(project, ref, status, opts));
  }

  /**
   * Run `fn` in the issue's chain: after every move already queued for it, before any queued
   * after. Called from inside a step of that chain, it runs at once instead of waiting on itself.
   */
  serialize<T>(projectId: string, number: number, fn: () => Promise<T>): Promise<T> {
    return this.chain(queueKey(projectId, { number }), fn, Promise.resolve());
  }

  private chain<T>(key: string, fn: () => Promise<T>, idle: Promise<unknown>): Promise<T> {
    const held = this.held.getStore();
    if (held?.has(key)) return fn();
    const step = () => this.held.run(new Set(held).add(key), fn);
    // Run whether the move before settled or threw.
    const tail = (this.queues.get(key) ?? idle).then(step, step);
    this.queues.set(key, tail);
    const drop = () => {
      if (this.queues.get(key) === tail) this.queues.delete(key);
    };
    void tail.then(drop, drop);
    return tail;
  }

  private async moveNow(
    project: Project,
    ref: TrackerRef,
    status: TrackerStatus,
    opts: SetStatusOptions & { comment?: string; reason?: string },
  ): Promise<MoveOutcome> {
    const tracker = this.columnsTracker(project);
    if (!tracker) return "no_columns";
    let moved: boolean;
    try {
      moved = await tracker.setStatus(project, ref, status, { onlyFrom: opts.onlyFrom });
    } catch (error) {
      if (!(error instanceof TrackerChecklistOpenError)) throw error;
      await checklistStillOpen(this.deps.inbox, project, tracker, ref, opts.reason);
      return "checklist_open";
    }
    if (moved && opts.comment) await tracker.comment(project, ref, opts.comment);
    return moved ? "moved" : "unchanged";
  }

  /**
   * Session, factory and lifecycle (parent rollup) events that move an issue; runs after commit,
   * never inside it. Moves for one issue run one after another, in the order their events arrived (NFR-5): each reads the
   * issue's column and then sets it, so two at once could land out of order (a give-up read
   * before the start it follows was written). Moves for different issues run independently.
   */
  onEvents(events: RawEventEnvelope[]): void {
    // Events committed by a step still queue behind it, never jump in as its own moves do.
    this.held.exit(() => {
      for (const e of events) {
        const work = this.eventWork(e);
        if (!work) continue;
        const run = () =>
          work
            .run()
            .catch((error: unknown) =>
              this.deps.log?.(`tracker status move (${e.type}): ${errorMessage(error)}`),
            );
        // The first move of an idle issue waits for the next turn, so it runs after the commit.
        // Nothing awaits it; a throwing `log` is swallowed and the next move still runs.
        void this.chain(work.issueKey, run, new Promise((r) => setImmediate(r))).catch(() => {});
      }
    });
  }

  private eventWork(e: RawEventEnvelope): EventWork | null {
    if (this.deps.rollups) {
      const rollup = rollupWork(e, this, {
        projects: this.deps.projects,
        store: this.deps.rollups,
      });
      if (rollup) return { issueKey: queueKey(rollup.projectId, rollup), run: rollup.run };
    }
    if (e.type === "session.created") {
      const { session } = e.payload as { session?: Session };
      if (!session?.projectId || !session.issue) return null;
      const projectId = session.projectId;
      const issue = session.issue;
      // A session started on an issue: the work has started (§5.2).
      return {
        issueKey: queueKey(projectId, issue),
        run: () => this.moveIssue(projectId, issue, "started", { onlyFrom: NOT_STARTED }),
      };
    }
    if (e.type === "factory.item.updated") {
      const { item } = e.payload as { item?: FactoryItem };
      if (!item?.issue) return null;
      if (this.factoryStages.get(item.id) === item.stage) return null;
      this.factoryStages.set(item.id, item.stage);
      const issue = item.issue;
      const issueKey = queueKey(item.projectId, issue);
      if (WORKING.has(item.stage)) {
        return {
          issueKey,
          run: () => this.moveIssue(item.projectId, issue, "started", { onlyFrom: NOT_STARTED }),
        };
      }
      if (gaveUp(item)) {
        // Only an issue CodeDen had started goes back: a closed or untouched one stays put.
        return {
          issueKey,
          run: () =>
            this.moveIssue(item.projectId, issue, "unstarted", {
              onlyFrom: ["started"],
              comment: giveUpComment(item),
            }),
        };
      }
    }
    return null;
  }

  private async moveIssue(
    projectId: string,
    issue: IssueRef,
    status: TrackerStatus,
    opts: SetStatusOptions & { comment?: string } = {},
  ): Promise<MoveOutcome> {
    const project = this.deps.projects.get(projectId);
    if (!this.columnsTracker(project)) return "no_columns";
    const ref = issue.key
      ? { number: issue.number, key: issue.key }
      : issueRef(this.deps.store, projectId, issue.number);
    return this.move(project, ref, status, opts);
  }
}

/** A move an event asks for, and the issue whose moves it queues behind. */
interface EventWork {
  issueKey: string;
  run: () => Promise<unknown>;
}

/**
 * One issue of a project. The number, not the key: an event's `IssueRef` may lack the key (it is
 * resolved from the projection later), and the number names the same issue in the project.
 */
function queueKey(projectId: string, issue: Pick<IssueRef, "number">): string {
  return `${projectId}#${issue.number}`;
}

/**
 * The factory gave up on the item (failed checks, stuck) or it was dropped (dismissed,
 * rejected). An infrastructure failure is not giving up: the factory puts it back by itself; nor
 * is a leaf too large that waits for its split (FR-F5), which then moves to started as an epic.
 */
function gaveUp(item: FactoryItem): boolean {
  if (item.stage === "rejected") return true;
  return item.stage === "failed" && item.failureKind !== "infrastructure" && !item.split;
}

function giveUpComment(item: FactoryItem): string {
  const verb = item.stage === "rejected" ? "dropped" : "gave up on";
  const why = item.reason ? `: ${item.reason}` : ".";
  return `CodeDen's software factory ${verb} this issue and put it back to do${why}`;
}

/**
 * The phrase every checklist-still-open comment carries. The PR follow-up keys on it to tell that
 * comment apart from others naming the PR's URL (CDEN-141).
 */
export const CHECKLIST_STILL_OPEN_MARKER = "still has open checklist items";

/**
 * The tracker would not complete the issue while its checklist has open items (FR-W2): it stays
 * where it is (started). Comment once and raise one inbox item per issue; an item still open
 * means both were done already.
 */
export async function checklistStillOpen(
  inbox: Pick<InboxService, "find" | "put">,
  project: Project,
  tracker: IssueTracker,
  ref: TrackerRef,
  reason?: string,
): Promise<void> {
  const id = `inbox:tracker-checklist:${project.id}:${ref.key}`;
  if (inbox.find(id)?.status === "open") return;
  const why = reason ? `${reason}, but ` : "";
  const text = `${why}${ref.key} ${CHECKLIST_STILL_OPEN_MARKER}, so CodeDen left it in progress rather than completing it. Tick the items that are done, then complete it.`;
  await tracker.comment(project, ref, text);
  const now = new Date().toISOString();
  inbox.put({
    id,
    kind: "message",
    status: "open",
    priority: "normal",
    notify: "needs_you",
    title: `${ref.key}: checklist still open`,
    body: text,
    projectId: project.id,
    sessionId: null,
    threadId: null,
    itemId: null,
    requestId: null,
    issue: { number: ref.number, key: ref.key, url: tracker.issueUrl(project, ref) },
    pr: null,
    automationRunId: null,
    createdAt: now,
    updatedAt: now,
    resolvedAt: null,
    resolution: null,
  });
}
