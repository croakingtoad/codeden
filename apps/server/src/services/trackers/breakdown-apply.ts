import type { BreakdownDecision, BreakdownProposal, Project } from "@codeden/contracts";
import type { AppServices } from "../container";
import { conflict, errorMessage, ServiceError } from "../errors";
import { decideRevision } from "./breakdowns";
import { finishLeafSplit } from "./leaf-split";
import type { IssueTracker, TrackerLink, TrackerRef } from "./types";

/**
 * Applying an approved breakdown to the tracker (FR-L8, NFR-5): its children are created under
 * the epic, in order, at most once. An apply that stopped part way (a tracker error, or a restart)
 * is resumed: the children already under the epic are found and only the missing ones are created.
 */

export type BreakdownServices = Pick<
  AppServices,
  | "db"
  | "store"
  | "inbox"
  | "trackers"
  | "projects"
  | "orchestration"
  | "factory"
  | "github"
  | "statusMoves"
>;

/**
 * The mark on a created child's body: which epic's breakdown it comes from, the revision and its
 * position there (`EPIC#r2.1`). Positions count inside each revision, so an extension's children
 * are told from the original's by the revision. A resume finds a child by it even when the stored
 * keys lag the tracker; an HTML comment, as on CodeDen's own comments, so the tracker doesn't show
 * it. A mark without a revision (`EPIC#1`, written before extensions existed) is revision 1's.
 */
const childMark = (p: Pick<BreakdownProposal, "issueKey" | "revision">, position: number) =>
  `<!-- codeden:breakdown ${p.issueKey}#r${p.revision}.${position + 1} -->`;
const CHILD_MARK = /<!-- codeden:breakdown ([^\s#]+)#(?:r(\d+)\.)?(\d+) -->/;

/** What a stopped approval left behind, in words: which children exist and what is missing. */
export function stoppedText(
  proposal: Pick<BreakdownProposal, "issueKey" | "children">,
  createdKeys: string[],
  error: string,
): string {
  const total = proposal.children.length;
  const created =
    createdKeys.length > 0
      ? `created ${createdKeys.length} of ${total} children (${createdKeys.join(", ")})`
      : `created none of its ${total} children`;
  return `The approval ${created}, then the tracker failed: ${error}. The other ${total - createdKeys.length} were not created. Resume it to create them: the children already under ${proposal.issueKey} are found and not created again.`;
}

/** An approval that stopped part way: the message says which children exist (CDEN-246). */
export class BreakdownApplyStopped extends ServiceError {
  constructor(
    message: string,
    readonly createdKeys: string[],
  ) {
    super(502, "breakdown_apply_failed", message);
  }
}

/** The issues with a decision being carried out, per server (keyed by its event store). */
const decidingByStore = new WeakMap<BreakdownServices["store"], Set<string>>();

/**
 * One decision or apply per issue at a time, from the inbox, a dark factory or a resume: a second
 * one waits for the first to end (409 `breakdown_busy`), so two applies never race to create.
 */
export async function oneAtATime<T>(
  s: Pick<BreakdownServices, "store">,
  project: Project,
  issueKey: string,
  fn: () => Promise<T>,
): Promise<T> {
  let deciding = decidingByStore.get(s.store);
  if (!deciding) {
    deciding = new Set();
    decidingByStore.set(s.store, deciding);
  }
  const lock = `${project.id}#${issueKey}`;
  if (deciding.has(lock)) {
    throw conflict(
      `A decision on ${issueKey}'s breakdown is still being carried out: wait for it, then decide again`,
      "breakdown_busy",
    );
  }
  deciding.add(lock);
  try {
    return await fn();
  } finally {
    deciding.delete(lock);
  }
}

/**
 * How far before the approval an unmarked child may have been created and still be claimed by
 * title. `createdAt` comes from the tracker's clock and the approval's `at` from CodeDen's, so a
 * tracker clock running a little behind would otherwise date CodeDen's own first child before the
 * approval and resume would create it again (CDEN-267). A child older than this is a person's.
 */
const CLOCK_SKEW_MS = 2 * 60_000;

interface Found {
  ref: TrackerRef;
  links: TrackerLink[];
}

/**
 * The children of the breakdown already under the epic, by position. The stored keys can lag the
 * tracker (a restart cuts an apply before they are recorded; a create can fail after the issue
 * exists), so the tracker is read. A child is found by its mark, for this revision only; one whose
 * mark a person removed is found by its title (a child marked for another revision never is), but
 * only when it was created at or after the approval (less `CLOCK_SKEW_MS`), so an older issue a
 * person filed under the epic is never claimed (CDEN-256). A child with no `createdAt` can't be
 * dated, so it is never claimed by title: the proposal child is created instead, since a duplicate
 * is safer than taking a person's issue. Each issue counts once, so nothing is created twice.
 */
async function existingChildren(
  project: Project,
  tracker: IssueTracker,
  proposal: BreakdownProposal,
  approvedAt: string,
): Promise<(Found | undefined)[]> {
  const epic = await tracker.getIssue(project, {
    number: proposal.issueNumber,
    key: proposal.issueKey,
  });
  const cutoff = Date.parse(approvedAt) - CLOCK_SKEW_MS;
  const found: (Found | undefined)[] = [];
  const unmarked: Array<Found & { title: string }> = [];
  for (const ref of epic.children ?? []) {
    const issue = await tracker.getIssue(project, ref);
    const entry = { ref, links: issue.links ?? [] };
    const mark = CHILD_MARK.exec(issue.body ?? "");
    if (!mark) {
      if (issue.createdAt && Date.parse(issue.createdAt) >= cutoff) {
        unmarked.push({ ...entry, title: issue.title.trim() });
      }
    } else if (mark[1] === proposal.issueKey && Number(mark[2] ?? 1) === proposal.revision) {
      found[Number(mark[3]) - 1] ??= entry;
    }
  }
  proposal.children.forEach((child, i) => {
    if (found[i]) return;
    const at = unmarked.findIndex((u) => u.title === child.title.trim());
    if (at >= 0) found[i] = unmarked.splice(at, 1)[0];
  });
  return found;
}

/**
 * Create an approved revision's children in the tracker, in order, under the issue; each
 * `blockedBy` names the keys of the siblings before it. The approval is recorded first, so it is
 * applied once (CDEN-247), then again with the keys created. When the tracker fails part way, the
 * record carries its error (`applyError`, CDEN-246) and this throws a 502 saying which exist.
 *
 * `resume` finds the children already under the epic first, creates only the missing ones and
 * adds the waits (blocked_by links) the found ones lack. Either way, a leaf the factory worked on
 * is then split (`leaf-split.ts`), and the project syncs soon after.
 */
export async function applyRevision(
  s: Pick<BreakdownServices, "store" | "github" | "factory" | "statusMoves">,
  project: Project,
  tracker: IssueTracker,
  proposal: BreakdownProposal,
  /** Who approved it and when; a resume passes the stored decision, with the keys it holds. */
  approval: Pick<BreakdownDecision, "by" | "at" | "createdKeys">,
  resume: boolean,
): Promise<string[]> {
  const refs: (TrackerRef | undefined)[] = [];
  const keys = () => refs.flatMap((r) => (r ? [r.key] : []));
  const record = (createdKeys: string[], applyError?: string) =>
    decideRevision(s.store, proposal, {
      state: "approved",
      by: approval.by,
      at: approval.at,
      feedback: null,
      createdKeys,
      ...(applyError ? { applyError } : {}),
    });
  // Recorded before anything is created. A resume clears the error here, so a restart during it
  // leaves an approval that is resumed like any other.
  record(approval.createdKeys);
  // Until the tracker is read, the stored keys are the best account of what exists.
  let known = !resume;
  try {
    const found = resume ? await existingChildren(project, tracker, proposal, approval.at) : [];
    known = true;
    for (const [i, child] of proposal.children.entries()) {
      const have = found[i];
      if (have) {
        refs[i] = have.ref;
        continue;
      }
      const created = await tracker.createIssue(project, {
        title: child.title,
        body: child.body ? `${child.body}\n\n${childMark(proposal, i)}` : childMark(proposal, i),
        labels: [],
        type: child.type ?? undefined,
        parent: proposal.issueKey,
        phase: child.phase ?? undefined,
        blockedBy: child.blockedBy.flatMap((j) => refs[j]?.key ?? []),
        checklist: child.checklist,
      });
      refs[i] = { number: created.number, key: created.key ?? `#${created.number}` };
    }
    // A found child may lack its waits: created before them, or its links step failed.
    for (const [i, have] of found.entries()) {
      if (!have || !tracker.link) continue;
      for (const j of proposal.children[i]?.blockedBy ?? []) {
        const blocker = refs[j];
        if (!blocker) continue;
        const linked = have.links.some((l) => l.kind === "blocked_by" && l.key === blocker.key);
        if (!linked) await tracker.link(project, blocker, { blocks: [have.ref] });
      }
    }
  } catch (error) {
    const applyError = errorMessage(error) || "unknown error";
    const made = known ? keys() : approval.createdKeys;
    record(made, applyError);
    throw new BreakdownApplyStopped(stoppedText(proposal, made, applyError), made);
  }
  record(keys());
  // A leaf the factory worked on was split (FR-F5): its item closes, the children get its links.
  await finishLeafSplit(s, project, tracker, proposal, keys());
  // The next sync reads the children in: the issue becomes an epic and its children enter the
  // lifecycle scheduler (FR-L12), which schedules from the synced issues.
  s.github.trackerSync.soon(project.id);
  return keys();
}
