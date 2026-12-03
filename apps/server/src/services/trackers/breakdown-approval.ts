import type {
  BreakdownDecision,
  BreakdownDecisionRequest,
  BreakdownProposal,
  BreakdownResponse,
  BreakdownRevision,
  Project,
} from "@codeden/contracts";
import type { AppServices } from "../container";
import { badRequest, conflict, errorMessage, notFound, ServiceError } from "../errors";
import { appliedMessage, appliedRevision, breakdownRevisions, decideRevision } from "./breakdowns";
import type { IssueTracker } from "./types";

/**
 * Breakdown approval (FR-L8). In Manual, Assisted and software factory projects every proposal
 * waits in the inbox, one item per issue that each new revision replaces. From there a person
 * approves it (its children are created in the tracker), asks for changes (the PM revises it and
 * proposes again) or edits the epic or its PRD in the tracker first (then the PM re-proposes from
 * the edited source). A dark factory approves by itself and records it as a factory decision.
 */

export type BreakdownServices = Pick<
  AppServices,
  "db" | "store" | "inbox" | "trackers" | "projects" | "orchestration" | "factory"
>;

/** The inbox item of an issue's breakdown; every revision reuses it. */
export const breakdownInboxId = (projectId: string, issueKey: string) =>
  `inbox:breakdown:${projectId}:${issueKey}`;

/** The project's tracker when its issues nest (`capabilities.hierarchy`); null otherwise. */
export function hierarchyTracker(s: Pick<AppServices, "trackers">, project: Project) {
  const tracker = s.trackers.forProject(project);
  return tracker && tracker.capabilities.hierarchy > 0 ? tracker : null;
}

/** The proposal as the inbox shows it: each child with its type, cycle, waits and checklist. */
function proposalText(proposal: BreakdownProposal): string {
  const head = proposal.extendsRevision
    ? `Revision ${proposal.revision} adds ${proposal.children.length} children to the approved breakdown (revision ${proposal.extendsRevision}); the children already created stay as they are.`
    : `Revision ${proposal.revision}: ${proposal.children.length} children.`;
  const lines = [head, ""];
  proposal.children.forEach((c, i) => {
    const meta = [
      c.type,
      c.phase && `cycle ${c.phase}`,
      c.blockedBy.length > 0 && `waits for ${c.blockedBy.map((j) => j + 1).join(", ")}`,
    ].filter(Boolean);
    lines.push(`${i + 1}. ${c.title}${meta.length > 0 ? ` (${meta.join("; ")})` : ""}`);
    for (const item of c.checklist) lines.push(`   - [ ] ${item}`);
  });
  return lines.join("\n");
}

function putInbox(
  s: BreakdownServices,
  project: Project,
  tracker: IssueTracker,
  proposal: BreakdownProposal,
  text: { title: string; body: string },
): void {
  const id = breakdownInboxId(project.id, proposal.issueKey);
  const existing = s.inbox.find(id);
  const now = new Date().toISOString();
  const ref = { number: proposal.issueNumber, key: proposal.issueKey };
  s.inbox.put({
    id,
    kind: "breakdown_approval",
    status: "open",
    priority: "normal",
    notify: "needs_you",
    title: text.title,
    body: text.body,
    projectId: project.id,
    sessionId: null,
    threadId: null,
    itemId: null,
    requestId: null,
    issue: { ...ref, url: tracker.issueUrl(project, ref), tracker: tracker.kind },
    pr: null,
    automationRunId: null,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
    resolvedAt: null,
    resolution: null,
  });
}

function closeInbox(s: BreakdownServices, project: Project, issueKey: string, note: string) {
  const open = s.inbox.find(breakdownInboxId(project.id, issueKey));
  if (open?.status === "open") s.inbox.close(open, "resolved", { note });
}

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
  return `The approval ${created}, then the tracker failed: ${error}. The other ${total - createdKeys.length} were not created. CodeDen can't resume a stopped approval yet: create the rest under ${proposal.issueKey} in the tracker.`;
}

/**
 * Create an approved revision's children in the tracker, in order, under the issue; each
 * `blockedBy` names the keys of the siblings created before it. The approval is recorded first,
 * so a second approval of the same revision is refused, then again with the keys created. When
 * the tracker fails part way, that record carries its error (`applyError`, CDEN-246) and this
 * throws a 502 saying which children exist.
 */
async function applyRevision(
  s: BreakdownServices,
  project: Project,
  tracker: IssueTracker,
  proposal: BreakdownProposal,
  by: BreakdownDecision["by"],
): Promise<string[]> {
  const at = new Date().toISOString();
  const approved = { state: "approved", by, at, feedback: null } as const;
  decideRevision(s.store, proposal, { ...approved, createdKeys: [] });
  const keys: string[] = [];
  try {
    for (const child of proposal.children) {
      const created = await tracker.createIssue(project, {
        title: child.title,
        body: child.body,
        labels: [],
        type: child.type ?? undefined,
        parent: proposal.issueKey,
        phase: child.phase ?? undefined,
        blockedBy: child.blockedBy.map((i) => keys[i]).filter((k): k is string => !!k),
        checklist: child.checklist,
      });
      keys.push(created.key);
    }
  } catch (error) {
    const applyError = errorMessage(error) || "unknown error";
    decideRevision(s.store, proposal, { ...approved, createdKeys: keys, applyError });
    throw new BreakdownApplyStopped(stoppedText(proposal, keys, applyError), keys);
  }
  decideRevision(s.store, proposal, { ...approved, createdKeys: keys });
  return keys;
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

/**
 * Route a proposal the PM just stored (FR-L8 mode rule): a dark factory approves it and records
 * the decision, including an approval that stopped part way; every other mode puts it in the
 * inbox, replacing the previous revision there.
 */
export async function routeProposal(
  s: BreakdownServices,
  project: Project,
  proposal: BreakdownProposal,
  issueTitle: string,
): Promise<{ approved: false } | { approved: true; createdKeys: string[] }> {
  const tracker = hierarchyTracker(s, project);
  if (!tracker) throw badRequest(`${project.name}'s issue tracker has no subtasks`);
  const name = `${proposal.issueKey} ${issueTitle}`.trim();
  if (project.autonomyMode !== "dark_factory") {
    putInbox(s, project, tracker, proposal, {
      title: proposal.extendsRevision
        ? `Approve more children for ${name}`
        : `Approve the breakdown of ${name}`,
      body: proposalText(proposal),
    });
    return { approved: false };
  }
  const question = `Approve the breakdown of ${name} (revision ${proposal.revision}, ${proposal.children.length} children)?`;
  const reasoning =
    "A dark factory approves breakdowns by itself. To change it, edit the children in the tracker.";
  let createdKeys: string[];
  try {
    createdKeys = await applyRevision(s, project, tracker, proposal, "factory");
  } catch (error) {
    if (error instanceof BreakdownApplyStopped) {
      s.factory.recordProjectDecision(project.id, {
        question,
        decision: `Approved, but stopped: ${error.message}`,
        reasoning,
      });
    }
    throw error;
  }
  s.factory.recordProjectDecision(project.id, {
    question,
    decision: `Approved: created ${createdKeys.join(", ")} under ${proposal.issueKey}.`,
    reasoning,
  });
  return { approved: true, createdKeys };
}

/** Which decisions a revision in this state still takes. */
const NEXT: Record<"none" | BreakdownDecision["state"], BreakdownDecisionRequest["decision"][]> = {
  none: ["approve", "request_changes", "edit_in_tracker"],
  editing: ["approve", "request_changes", "edited"],
  approved: [],
  changes_requested: [],
  edited: [],
};

/** A person's decision on the latest revision of an issue's breakdown, from the inbox. */
export async function decideBreakdown(
  s: BreakdownServices,
  projectId: string,
  issueKey: string,
  req: BreakdownDecisionRequest,
): Promise<BreakdownResponse> {
  const project = s.projects.get(projectId);
  const tracker = hierarchyTracker(s, project);
  if (!tracker) throw badRequest(`${project.name}'s issue tracker has no subtasks`);
  const revisions = breakdownRevisions(s.db, project.id, issueKey);
  const latest = revisions.at(-1);
  if (!latest) throw notFound(`No breakdown proposed for ${issueKey}`, "breakdown_not_found");
  // Applied once (CDEN-247): from the stored decisions, so it holds after a restart too. Only an
  // extension, proposed as one after the approval, adds to it (CDEN-250).
  const applied = appliedRevision(revisions);
  if (applied && applied.revision !== latest.revision && !latest.extendsRevision) {
    throw conflict(appliedMessage(applied), "breakdown_applied");
  }
  if (req.revision !== latest.revision) {
    throw conflict(
      `The breakdown of ${issueKey} changed since it was shown: read revision ${latest.revision}, then decide again`,
      "breakdown_changed",
    );
  }
  if (latest.decision?.applyError) {
    throw conflict(
      stoppedText(latest, latest.decision.createdKeys, latest.decision.applyError),
      "breakdown_apply_failed",
    );
  }
  if (!NEXT[latest.decision?.state ?? "none"].includes(req.decision)) {
    throw conflict(
      `Revision ${latest.revision} of ${issueKey}'s breakdown is ${latest.decision?.state}; it can't be ${req.decision}`,
      "breakdown_not_pending",
    );
  }
  // One decision per issue at a time: a second one, on any revision, waits for the first to end.
  const deciding = inFlight(s);
  const lock = `${project.id}#${issueKey}`;
  if (deciding.has(lock)) {
    throw conflict(
      `A decision on ${issueKey}'s breakdown is still being carried out: wait for it, then decide again`,
      "breakdown_busy",
    );
  }
  deciding.add(lock);
  try {
    await decide(s, project, tracker, latest, req);
  } finally {
    deciding.delete(lock);
  }
  return { issueKey, revisions: breakdownRevisions(s.db, project.id, issueKey) };
}

/** The issues with a decision being carried out, per server (keyed by its event store). */
const decidingByStore = new WeakMap<BreakdownServices["store"], Set<string>>();
function inFlight(s: BreakdownServices): Set<string> {
  const known = decidingByStore.get(s.store);
  if (known) return known;
  const set = new Set<string>();
  decidingByStore.set(s.store, set);
  return set;
}

async function decide(
  s: BreakdownServices,
  project: Project,
  tracker: IssueTracker,
  latest: BreakdownRevision,
  req: BreakdownDecisionRequest,
): Promise<void> {
  const { issueKey, issueNumber, revision } = latest;
  const at = new Date().toISOString();
  const record = (state: BreakdownDecision["state"], feedback: string | null = null) =>
    decideRevision(s.store, latest, { state, by: "user", at, feedback, createdKeys: [] });
  // The PM hears first; the decision is recorded and the card closed only once it did (CDEN-246),
  // so a PM that can't be reached leaves the card as it was, to decide again.
  const tellPm = async (text: string) => {
    try {
      await s.orchestration.messagePm(project.id, text, { caller: "ui", sessionId: null });
    } catch (error) {
      throw new ServiceError(
        502,
        "pm_unreachable",
        `The project manager couldn't be told, so nothing was recorded: ${errorMessage(error)}. Try again.`,
      );
    }
  };
  const extend = latest.extendsRevision ? " and extend: true (only the new children)" : "";
  const replan = `Call plan_epic with number ${issueNumber} to read it again with its earlier revisions, then call it with the revised children${extend}: the new revision goes back to the inbox.`;
  switch (req.decision) {
    case "approve": {
      // The card closes only once every child exists; a stop keeps it open, saying what is missing.
      try {
        await applyRevision(s, project, tracker, latest, "user");
      } catch (error) {
        if (error instanceof BreakdownApplyStopped) {
          putInbox(s, project, tracker, latest, {
            title: `Approval stopped part way: ${issueKey}`,
            body: `${error.message}\n\n${proposalText(latest)}`,
          });
        }
        throw error;
      }
      closeInbox(s, project, issueKey, "Approved");
      return;
    }
    case "request_changes": {
      const quoted = req.feedback
        .split("\n")
        .map((l) => `> ${l}`)
        .join("\n");
      await tellPm(
        `A person asked for changes to revision ${revision} of the breakdown of ${issueKey} before approving it:\n\n${quoted}\n\n${replan}`,
      );
      record("changes_requested", req.feedback);
      closeInbox(s, project, issueKey, "Changes requested");
      return;
    }
    case "edit_in_tracker": {
      record("editing");
      putInbox(s, project, tracker, latest, {
        title: `Editing in the tracker first: ${issueKey}`,
        body: `Edit ${issueKey} or its linked PRD in the tracker, then choose "Done editing": the project manager proposes the breakdown again from the edited source.\n\n${proposalText(latest)}`,
      });
      return;
    }
    case "edited": {
      await tellPm(
        `A person edited ${issueKey} or its linked PRD in the tracker instead of approving revision ${revision} of its breakdown. Propose it again from the edited source. ${replan}`,
      );
      record("edited");
      closeInbox(s, project, issueKey, "Edited in the tracker");
      return;
    }
  }
}
