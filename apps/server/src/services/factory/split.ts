import type {
  FactoryItem,
  FactoryItemStage,
  FactoryLoop,
  MergeCheck,
  Project,
} from "@codeden/contracts";
import { errorMessage } from "../errors";
import { type FactoryContext, factoryNotice } from "./context";
import { failItem } from "./outcomes";
import { isBusy } from "./sessions";

/**
 * Splitting a leaf too big to build in one go (FR-F5). On a tracker whose issues nest, a failed
 * size check doesn't end in a plain failure: the PM is asked to split the issue with `plan_epic`,
 * the same tool and approval rule as the Decompose step (`decompose.ts`, FR-L8): the proposal
 * waits in the inbox for a person, or a dark factory approves it and records a factory decision.
 * Once the breakdown is applied, the original's children exist in the tracker (it is an epic now)
 * and `closeAsSplit` ends the item: its sessions are stopped, the item is `split`, and its pull
 * request is closed with its branch kept for reference. The children enter intake like any leaf.
 * GitHub Issues don't nest, so their items keep the size failure of `failures.ts` (NFR-3).
 */

/** Stages of an item whose work is over: a split of its issue no longer concerns it. */
const OVER: ReadonlySet<FactoryItemStage> = new Set(["merged", "reverted", "rejected", "split"]);

/** Whether the item's issue can be split in the project's tracker (its issues nest). */
export function canSplit(ctx: FactoryContext, item: FactoryItem): boolean {
  return item.issue !== null && ctx.issues.nestsIssues?.(item.projectId) === true;
}

/** The notice that asks the PM to split an item's issue; one per item and pull request. */
export function splitNoticeId(item: Pick<FactoryItem, "id" | "pr">): string {
  return `factory.split:${item.id}:${item.pr?.number ?? ""}`;
}

/**
 * The size check failed on a leaf of a nesting tracker: the item stops (not counted towards the
 * pause, like any size failure), marked as waiting for its split, and the PM is woken to propose
 * one with `plan_epic`, or to allow the change with `factory_allow_large_change` when it can't be
 * split. Its pull request and worktree stay until then.
 */
export async function requestSplit(
  ctx: FactoryContext,
  loop: FactoryLoop,
  item: FactoryItem,
  failed: MergeCheck[],
): Promise<FactoryLoop> {
  const issue = item.issue;
  if (!issue) return loop;
  const size = failed.find((c) => c.name === "size")?.detail ?? "over the size limit";
  const reason = failed.map((c) => `${c.name}: ${c.detail ?? "failed"}`).join("; ");
  const at = ctx.now().toISOString();
  // Marked before it fails, so the failure reads as waiting for a split, not as giving up.
  ctx.store.updateItem(
    item.id,
    (i) => ({ ...i, split: i.split ?? { requestedAt: at, childKeys: [] } }),
    {
      touch: false,
    },
  );
  const next = failItem(ctx, loop, item, reason, { countsAsFailure: false, notify: false });
  ctx.store.updateItem(
    item.id,
    (i) => ({ ...i, note: "Too large: waiting for the project manager to propose a split" }),
    { touch: false },
  );
  const name = issue.key ?? `#${issue.number}`;
  const others = failed.filter((c) => c.name !== "size");
  factoryNotice(ctx, {
    id: splitNoticeId(item),
    projectId: item.projectId,
    target: "pm",
    event: "failed",
    title: `Split ${name}: too large for the factory`,
    text: [
      `${name} "${item.title}" (item ${item.id}${item.pr ? `, pull request #${item.pr.number}` : ""}) is too large for the factory: ${size}.`,
      others.length > 0
        ? `It also failed: ${others.map((c) => `${c.name} (${c.detail ?? "failed"})`).join("; ")}.`
        : "Every other check that ran passed.",
      "Decide now; don't ask the user:",
      `- If the work can be split, call plan_epic with number ${issue.number} to read the issue, its linked documents and cycles, then call it with the smaller children that together cover it (each under the limit, with acceptance criteria). The split is approved like any breakdown; once it is, the children are created under ${name}, which becomes an epic, each child gets its links, this item closes as split and its branch is kept for reference. The factory builds the children.`,
      `- If it can't be split (an initial scaffold, a stack migration), call factory_allow_large_change with item ${item.id} and the reason.`,
    ].join("\n"),
    itemIds: [item.id],
  });
  await ctx.issues
    .comment(
      item.projectId,
      issue.number,
      `This issue's change is larger than the CodeDen factory's size limit (${size}). The project manager will propose splitting it into subtasks, or allow it as one change.`,
    )
    .catch((error: unknown) => ctx.log?.(`factory: comment: ${errorMessage(error)}`));
  return next;
}

/** The item of the project working on (or waiting for) this issue, if any. */
export function splittableItem(
  ctx: FactoryContext,
  projectId: string,
  issueNumber: number,
): FactoryItem | null {
  return (
    ctx.store
      .items(projectId)
      .find(
        (i) => i.issue?.number === issueNumber && !OVER.has(i.stage) && i.source !== "revert",
      ) ?? null
  );
}

/**
 * The item's issue was split: its children exist in the tracker. Its running sessions are stopped
 * (the cleanup step archives them once they are idle: worktrees go, branches and transcripts
 * stay), the item closes as `split`, and its open pull request is closed with a note; its branch
 * is kept for reference. Idempotent: an item already split is returned as it is.
 */
export async function closeAsSplit(
  ctx: FactoryContext,
  item: FactoryItem,
  childKeys: string[],
): Promise<FactoryItem> {
  if (item.stage === "split") return item;
  const at = ctx.now().toISOString();
  const children = childKeys.join(", ");
  const closed = ctx.store.updateItem(item.id, (i) => ({
    ...i,
    stage: "split",
    split: { requestedAt: i.split?.requestedAt ?? at, childKeys },
    reason: `Split into ${children}`,
    note: null,
    finishedAt: at,
  }));
  for (const id of [item.reviewerSessionId, item.builderSessionId]) {
    const session = id ? ctx.repo.find(id)?.session : undefined;
    if (session && isBusy(session)) await ctx.sessions.stop(session.id);
  }
  if (item.pr && (item.pr.state === "open" || item.pr.state === "draft")) {
    const refused = await ctx.codeHost
      .closePr(item.projectId, item.pr.number, splitPrComment(closed, children))
      .then(
        () => false,
        (error: unknown) => {
          ctx.log?.(`factory: close split PR: ${errorMessage(error)}`);
          return true;
        },
      );
    // Refused: `closeSplitPrs` tries again on a later tick (a split item is never revisited).
    if (refused) {
      return ctx.store.updateItem(
        item.id,
        (i) => ({ ...i, nudges: { ...i.nudges, [SPLIT_PR_CLOSE]: at } }),
        { touch: false },
      );
    }
  }
  return closed;
}

/** Set on a split item whose pull request couldn't be closed; cleared once it is. */
const SPLIT_PR_CLOSE = "split_pr_close";

/** The comment a split item's pull request is closed with. */
function splitPrComment(item: FactoryItem, children: string): string {
  const name = item.issue?.key ?? (item.issue ? `#${item.issue.number}` : "its issue");
  return `${name} was too large for the CodeDen factory and was split into ${children}, which the factory builds instead. This pull request is closed; its branch is kept for reference.`;
}

/**
 * Close, each tick, the pull requests of split items that the code host refused to close when
 * they split (`closeAsSplit`): the record stays while it still refuses, and goes once the PR is
 * closed or is no longer open.
 */
export async function closeSplitPrs(ctx: FactoryContext, project: Project): Promise<void> {
  for (const item of ctx.store.items(project.id)) {
    if (!item.nudges[SPLIT_PR_CLOSE]) continue;
    const pr = item.stage === "split" ? item.pr : null;
    const state = pr ? (ctx.codeHost.prRef(project.id, pr.number)?.state ?? pr.state) : null;
    if (pr && (state === "open" || state === "draft")) {
      try {
        await ctx.codeHost.closePr(
          project.id,
          pr.number,
          splitPrComment(item, (item.split?.childKeys ?? []).join(", ")),
        );
      } catch (error) {
        ctx.log?.(`factory: close split PR #${pr.number}: ${errorMessage(error)}`);
        continue;
      }
    }
    ctx.store.updateItem(
      item.id,
      (i) => {
        const { [SPLIT_PR_CLOSE]: _closed, ...nudges } = i.nudges;
        return { ...i, nudges };
      },
      { touch: false },
    );
  }
}
