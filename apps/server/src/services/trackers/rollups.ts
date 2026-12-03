import type { GithubPr, Project, RawEventEnvelope, TrackerIssue } from "@codeden/contracts";
import { prClosingText } from "../github/graphql";
import type { IssueKeys } from "./refs";
import type { TrackerStatusMoves } from "./status-moves";
import type { IssueTracker, TrackerRef, TrackerStateType } from "./types";

/** The issue projection as rollups read it (`GithubStore`). */
export interface RollupStore extends IssueKeys {
  issues(projectId: string, state: "all", limit: number): TrackerIssue[];
  prs(projectId: string, state: "closed", limit: number): GithubPr[];
}

/** A parent move a lifecycle event asks for: run in the parent's queue of status moves. */
export interface RollupWork {
  projectId: string;
  /** The parent's number, whose moves this one queues behind. */
  number: number;
  run: () => Promise<unknown>;
}

/** Far more issues than one project's tree; the projection is local. */
const LIMIT = 100_000;

/** Where a rollup moves a parent from: a finished or canceled parent is never moved again. */
const NOT_STARTED: readonly TrackerStateType[] = ["backlog", "unstarted"];
const NOT_DONE: readonly TrackerStateType[] = ["backlog", "unstarted", "started"];

/**
 * Parents follow their children (FR-L6), for trackers with subtasks and status columns: a child
 * that starts starts its parent; a parent whose children are all closed is completed, with a
 * comment listing each child's merged PRs. A canceled child doesn't hold it back and is noted in
 * that comment. Both come from the derived lifecycle events (`issue.status_changed`,
 * `issue.children_completed`), so a level that completes completes the next one up when it
 * syncs, as deep as the tracker nests. Every move goes through `TrackerStatusMoves.move` in the
 * parent's queue: idempotent (a repeat moves and comments nothing, NFR-5), and an open checklist
 * on the parent is never forced. A replay of the log projects without notifying, so it writes
 * nothing to the tracker.
 */
export function rollupWork(
  e: RawEventEnvelope,
  moves: Pick<TrackerStatusMoves, "move" | "columnsTracker">,
  deps: { projects: { get(id: string): Project }; store: RollupStore },
): RollupWork | null {
  if (e.type === "issue.status_changed") {
    const { issue, stateType } = e.payload as { issue: TrackerIssue; stateType: string | null };
    if (stateType !== "started" || !issue.parentKey) return null;
    const parent = parentRef(deps.store, issue.projectId, issue.parentKey);
    if (!parent) return null;
    return {
      projectId: issue.projectId,
      number: parent.number,
      run: async () => {
        const project = deps.projects.get(issue.projectId);
        if (!rollsUp(moves.columnsTracker(project))) return;
        await moves.move(project, parent, "started", { onlyFrom: NOT_STARTED });
      },
    };
  }
  if (e.type === "issue.children_completed") {
    const { issue: parent } = e.payload as { issue: TrackerIssue };
    const ref = { number: parent.number, key: parent.key };
    return {
      projectId: parent.projectId,
      number: parent.number,
      run: async () => {
        const project = deps.projects.get(parent.projectId);
        const tracker = moves.columnsTracker(project);
        if (!rollsUp(tracker)) return;
        const children = deps.store
          .issues(parent.projectId, "all", LIMIT)
          .filter((c) => c.parentKey === parent.key)
          .sort((a, b) => a.key.localeCompare(b.key, "en", { numeric: true }));
        // Reopened since, or every child canceled: nothing was done to roll up.
        if (children.some((c) => c.state === "open")) return;
        if (children.every(canceled)) return;
        const merged = deps.store.prs(parent.projectId, "closed", LIMIT).filter((p) => p.mergedAt);
        await moves.move(project, ref, "completed", {
          onlyFrom: NOT_DONE,
          comment: summary(tracker, parent, children, merged),
          reason: `All of ${parent.key}'s subtasks are done`,
        });
      },
    };
  }
  return null;
}

function rollsUp(tracker: IssueTracker | null): tracker is IssueTracker {
  return (tracker?.capabilities.hierarchy ?? 0) > 0;
}

/** The parent's ref from its key (`CDEN-5`), when the projection has it under that key. */
function parentRef(store: IssueKeys, projectId: string, key: string): TrackerRef | null {
  const number = Number(/-(\d+)$/.exec(key)?.[1]);
  if (!Number.isSafeInteger(number) || number <= 0) return null;
  return store.issue(projectId, number)?.key === key ? { number, key } : null;
}

function canceled(issue: TrackerIssue): boolean {
  return (
    issue.stateType === "canceled" ||
    issue.stateReason === "not_planned" ||
    issue.stateReason === "duplicate"
  );
}

function summary(
  tracker: IssueTracker,
  parent: TrackerIssue,
  children: TrackerIssue[],
  merged: GithubPr[],
): string {
  const closes = (pr: GithubPr, child: TrackerIssue) =>
    tracker.capabilities.nativePrLinking
      ? pr.linkedIssues.includes(child.number)
      : tracker
          .parseClosingRefs(prClosingText(pr))
          .some((k) => k.toUpperCase() === child.key.toUpperCase());
  const lines = children.map((child) => {
    const prs = merged.filter((pr) => closes(pr, child)).sort((a, b) => a.number - b.number);
    const what = canceled(child)
      ? "canceled, not counted"
      : prs.length > 0
        ? prs.map((pr) => `[#${pr.number}](${pr.url})`).join(", ")
        : "no merged PR";
    return `- ${child.key} ${child.title}: ${what}`;
  });
  return `All subtasks of ${parent.key} are closed, so CodeDen completed it.\n\n${lines.join("\n")}`;
}
