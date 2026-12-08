import type { FactoryItem, GithubIssue, Project } from "@codeden/contracts";
import { type FactoryContext, factoryNotice } from "./context";

/**
 * The Decompose step (FR-F4): an epic the factory would take in (FR-L2: an issue with children;
 * only leaves are built, FR-L3) goes to the PM to plan its breakdown with `plan_epic`. The tool
 * routes the proposal by mode (FR-L8, `trackers/breakdown-approval.ts`): it waits in the inbox for
 * a person, or a dark factory approves it, records a factory decision and creates the children.
 * Children the tracker then holds are new open leaves, which intake takes in like any other issue.
 * GitHub issues have no children, so they never come here (NFR-3).
 */

/** The notice that hands an epic to the PM. Its id is per epic, so it is stored only once. */
export function decomposeNoticeId(projectId: string, issue: Pick<GithubIssue, "number">): string {
  return `factory.decompose:${projectId}:${issue.number}`;
}

/** Hand an epic to the PM for its breakdown, once (the notice store keeps the first by id). */
export function decomposeEpic(ctx: FactoryContext, project: Project, epic: GithubIssue): void {
  const name = epic.key ?? `#${epic.number}`;
  const n = epic.childCount ?? 0;
  factoryNotice(ctx, {
    id: decomposeNoticeId(project.id, epic),
    projectId: project.id,
    target: "pm",
    event: "triage_needed",
    title: `Decompose ${name}`,
    text: [
      `${name} "${epic.title}" is an epic (${n} subtask${n === 1 ? "" : "s"}) and only leaves are built.`,
      `Call plan_epic with number ${epic.number} to read it, its subtasks and linked documents, then propose the children its subtasks don't cover yet (extend: true once a breakdown is approved).`,
      "If the existing subtasks already cover the work, propose nothing. The factory builds the children once they are in the tracker.",
    ].join(" "),
  });
}

/**
 * An epic listed as ignored (its author isn't trusted, CDEN-291) that was let in since: its author
 * became trusted, it was delegated to CodeDen, or a person let it in. It goes to the Decompose
 * step like any epic taken in, never to classification (only leaves are built, FR-L3), and its
 * item closes as `split`: the factory builds the children instead.
 */
export function decomposeLetInEpic(
  ctx: FactoryContext,
  project: Project,
  item: FactoryItem,
  epic: GithubIssue,
  letIn: { trust: FactoryItem["trust"]; note: string },
): FactoryItem {
  decomposeEpic(ctx, project, epic);
  return ctx.store.updateItem(item.id, (i) => ({
    ...i,
    stage: "split",
    trust: letIn.trust,
    reason: "An epic: handed to the PM to decompose; its subtasks are built instead",
    note: letIn.note,
    finishedAt: ctx.now().toISOString(),
  }));
}
