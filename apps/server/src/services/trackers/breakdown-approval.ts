import type {
  BreakdownDecision,
  BreakdownDecisionRequest,
  BreakdownProposal,
  BreakdownResponse,
  BreakdownRevision,
  Project,
} from "@codeden/contracts";
import { breakdownProposals } from "../../db/schema";
import type { AppServices } from "../container";
import { badRequest, conflict, errorMessage, notFound, ServiceError } from "../errors";
import {
  applyRevision,
  BreakdownApplyStopped,
  type BreakdownServices,
  oneAtATime,
  stoppedText,
} from "./breakdown-apply";
import {
  appliedMessage,
  appliedRevision,
  breakdownRevisions,
  decideRevision,
  resumable,
} from "./breakdowns";
import type { IssueTracker } from "./types";

/**
 * Breakdown approval (FR-L8). In Manual, Assisted and software factory projects every proposal
 * waits in the inbox, one item per issue that each new revision replaces. From there a person
 * approves it (its children are created in the tracker), asks for changes (the PM revises it and
 * proposes again) or edits the epic or its PRD in the tracker first (then the PM re-proposes from
 * the edited source). A dark factory approves by itself and records it as a factory decision.
 */

export type { BreakdownServices };
export { BreakdownApplyStopped, stoppedText };

/** The inbox item of an issue's breakdown; every revision reuses it. */
export const breakdownInboxId = (projectId: string, issueKey: string) =>
  `inbox:breakdown:${projectId}:${issueKey}`;

/** The issues whose breakdown lock is held, per store: what `breakdownState` reports as applying. */
const heldByStore = new WeakMap<BreakdownServices["store"], Set<string>>();

/** `oneAtATime`, noting while it runs that the issue's lock is held, for readers (CDEN-257). */
function locked<T>(
  s: BreakdownServices,
  project: Project,
  issueKey: string,
  fn: () => Promise<T>,
): Promise<T> {
  return oneAtATime(s, project, issueKey, async () => {
    const held = heldByStore.get(s.store) ?? new Set<string>();
    heldByStore.set(s.store, held);
    const lock = `${project.id}#${issueKey}`;
    held.add(lock);
    try {
      return await fn();
    } finally {
      held.delete(lock);
    }
  });
}

/**
 * An issue's breakdown as the card reads it: every revision, and whether a decision on it is being
 * carried out now. An approval in progress then reads as such, not as stopped (CDEN-257).
 */
export function breakdownState(
  s: Pick<BreakdownServices, "db" | "store">,
  projectId: string,
  issueKey: string,
): BreakdownResponse {
  return {
    issueKey,
    revisions: breakdownRevisions(s.db, projectId, issueKey),
    applying: heldByStore.get(s.store)?.has(`${projectId}#${issueKey}`) ?? false,
  };
}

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

/** The card of an approval the tracker stopped part way; resuming it from there creates the rest. */
function putStopped(
  s: BreakdownServices,
  project: Project,
  tracker: IssueTracker,
  revision: BreakdownProposal,
  error: BreakdownApplyStopped,
): void {
  putInbox(s, project, tracker, revision, {
    title: `Approval stopped part way: ${revision.issueKey}`,
    body: `${error.message}\n\n${proposalText(revision)}`,
  });
}

function closeInbox(s: BreakdownServices, project: Project, issueKey: string, note: string) {
  const open = s.inbox.find(breakdownInboxId(project.id, issueKey));
  if (open?.status === "open") s.inbox.close(open, "resolved", { note });
}

/**
 * Route a proposal the PM just stored (FR-L8 mode rule): a dark factory approves it and records
 * the decision, including an approval that stopped part way (which also gets the inbox card it is
 * resumed from); every other mode puts it in the inbox, replacing the previous revision there.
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
  const question = proposal.extendsRevision
    ? `Approve more children for ${name} (revision ${proposal.revision} adds ${proposal.children.length} to revision ${proposal.extendsRevision})?`
    : `Approve the breakdown of ${name} (revision ${proposal.revision}, ${proposal.children.length} children)?`;
  const reasoning =
    "A dark factory approves breakdowns by itself. To change it, edit the children in the tracker.";
  let createdKeys: string[];
  try {
    const approval = { by: "factory" as const, at: new Date().toISOString(), createdKeys: [] };
    createdKeys = await locked(s, project, proposal.issueKey, () =>
      applyRevision(s, project, tracker, proposal, approval, false),
    );
  } catch (error) {
    if (error instanceof BreakdownApplyStopped) {
      s.factory.recordProjectDecision(project.id, {
        question,
        decision: `Approved, but stopped: ${error.message}`,
        reasoning,
      });
      // Nothing resumes a stopped apply by itself, so it gets the same card as in the inbox modes.
      putStopped(s, project, tracker, proposal, error);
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
  if (req.decision === "resume") {
    if (!resumable(latest)) {
      throw conflict(
        `Revision ${latest.revision} of ${issueKey}'s breakdown has no stopped approval to resume`,
        "breakdown_not_pending",
      );
    }
  } else if (latest.decision?.applyError) {
    throw conflict(
      stoppedText(latest, latest.decision.createdKeys, latest.decision.applyError),
      "breakdown_apply_failed",
    );
  } else if (!NEXT[latest.decision?.state ?? "none"].includes(req.decision)) {
    throw conflict(
      `Revision ${latest.revision} of ${issueKey}'s breakdown is ${latest.decision?.state}; it can't be ${req.decision}`,
      "breakdown_not_pending",
    );
  }
  // One decision per issue at a time: a second one, on any revision, waits for the first to end.
  await locked(s, project, issueKey, () => decide(s, project, tracker, latest, req));
  return breakdownState(s, project.id, issueKey);
}

/**
 * Create an approved revision's children, or resume them; the card closes only once every child
 * exists, and a stop keeps it open saying what is missing and that it can be resumed.
 */
async function carryOut(
  s: BreakdownServices,
  project: Project,
  tracker: IssueTracker,
  latest: BreakdownRevision,
  approval: Pick<BreakdownDecision, "by" | "at" | "createdKeys">,
  resume: boolean,
): Promise<void> {
  // The card belongs to the issue's latest revision: an older one's apply (a revision resumed at
  // startup under a waiting extension) neither closes nor replaces it.
  const isLatest = () =>
    breakdownRevisions(s.db, project.id, latest.issueKey).at(-1)?.revision === latest.revision;
  try {
    await applyRevision(s, project, tracker, latest, approval, resume);
  } catch (error) {
    if (error instanceof BreakdownApplyStopped && isLatest()) {
      putStopped(s, project, tracker, latest, error);
    }
    throw error;
  }
  if (isLatest()) closeInbox(s, project, latest.issueKey, "Approved");
}

/**
 * At startup, resume the approvals a restart cut short (NFR-5): nothing is in flight yet, and the
 * children already under each epic are found, so none is created twice. One the tracker stopped
 * (`applyError`) waits for a person to resume it from the card, so a failing tracker isn't retried
 * on every start. Errors are logged; the card says what is missing.
 */
export async function resumeInterruptedApprovals(
  s: BreakdownServices,
  log: (msg: string) => void = () => undefined,
): Promise<void> {
  for (const row of s.db.select().from(breakdownProposals).all()) {
    const d = row.decision;
    if (d?.state !== "approved" || d.applyError || d.createdKeys.length >= row.children.length) {
      continue;
    }
    try {
      const project = s.projects.get(row.projectId);
      const tracker = hierarchyTracker(s, project);
      if (!tracker) continue;
      const latest = { ...row, decision: d, superseded: false };
      await locked(s, project, row.issueKey, () => carryOut(s, project, tracker, latest, d, true));
    } catch (error) {
      log(`breakdown of ${row.issueKey}: resume after restart stopped: ${errorMessage(error)}`);
    }
  }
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
    case "approve":
      await carryOut(s, project, tracker, latest, { by: "user", at, createdKeys: [] }, false);
      return;
    case "resume":
      // Resumed as approved then: same approver and time; the stored keys until the tracker is read.
      if (latest.decision) await carryOut(s, project, tracker, latest, latest.decision, true);
      return;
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
