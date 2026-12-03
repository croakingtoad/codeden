import { BreakdownChildren } from "@codeden/contracts";
import { z } from "zod";
import type { AppServices } from "../../../services/container";
import { ServiceError } from "../../../services/errors";
import { hierarchyTracker, routeProposal } from "../../../services/trackers/breakdown-approval";
import { breakdownRevisions, proposeBreakdown } from "../../../services/trackers/breakdowns";
import { isEpic } from "../../../services/trackers/epics";
import { issueRef } from "../../../services/trackers/refs";
import { defineTool, type ToolAvailabilityContext, ToolError } from "../../define";
import { projectFor } from "../shared/helpers";

/** Run `fn`, turning an expected service failure into an error the PM reads and acts on. */
function toolError<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    if (error instanceof ServiceError) throw new ToolError(error.message);
    throw error;
  }
}

/**
 * Listed only for callers in a project whose tracker nests issues: itsaplan, not GitHub Issues
 * (NFR-3). Without a caller context it stays listed, like the other issue tools.
 */
export function inHierarchyProject(
  services: AppServices,
  caller?: ToolAvailabilityContext,
): boolean {
  if (!caller) return true;
  if (!caller.projectId) return false;
  try {
    return hierarchyTracker(services, services.projects.get(caller.projectId)) !== null;
  } catch {
    return false;
  }
}

/**
 * `plan_epic` (FR-L7): without `children` it reads the issue (an epic, or an oversized leaf), its
 * linked documents, the project's cycles and the earlier revisions; with `children` it stores them
 * as the next revision of the issue's breakdown (A2) and routes it by mode (FR-L8): it waits in
 * the inbox for a person, or a dark factory approves it and its children are created.
 */
export const planEpic = defineTool({
  name: "plan_epic",
  description:
    "Plan the breakdown of an epic, or of a leaf too big to build in one go, into child issues. Call it first without `children`: it returns the issue, its linked documents (PRD, spec, ADRs), the project's cycles and any earlier proposals with the person's decision on each (feedback when they asked for changes). Then call it with `children` to propose them: each has a title, a body, a checklist (acceptance criteria), a type, a cycle (`phase`, an id from the cycles) and `blockedBy` (positions of EARLIER children in the list it waits for). Each call with `children` stores a new revision, which waits in the inbox for a person to approve; nothing is written to the tracker before that. In a dark factory it is approved at once and the children are created. Once a breakdown is approved it is applied once and takes no new revision: to add children it missed, call it with `extend: true` and ONLY the new children (not the ones already created); they are approved the same way and created next to the existing ones.",
  roles: ["pm"],
  scope: "project",
  isAvailable: inHierarchyProject,
  input: z.object({
    number: z.int().positive().describe("Issue number in the tracker (the 12 of CDEN-12)"),
    children: BreakdownChildren.optional().describe(
      "The proposed children, in build order; omit to read the issue first",
    ),
    extend: z
      .boolean()
      .optional()
      .describe(
        "Add `children` to a breakdown that is already approved, as new children only (`blockedBy` counts within them)",
      ),
  }),
  handler: async ({ number, children, extend }, { services, projectId }) => {
    const project = projectFor(services, projectId);
    const tracker = hierarchyTracker(services, project);
    if (!tracker) throw new ToolError(`${project.name}'s issue tracker has no subtasks`);
    // The tracker's own key: the projection may not have the issue yet (its ref reads `#N`).
    const issue = await tracker.getIssue(
      project,
      issueRef(services.github.data, project.id, number),
    );
    const key = issue.key;
    if (children) {
      // A child's cycle must be one the project has now (CDEN-189), not found out at approval.
      if (tracker.capabilities.phases && tracker.listPhases && children.some((c) => c.phase)) {
        const cycles = await tracker.listPhases(project);
        const ids = new Set(cycles.map((p) => p.id));
        const unknown = children.flatMap((c, i) =>
          c.phase && !ids.has(c.phase) ? [`child ${i} ("${c.title}") names cycle ${c.phase}`] : [],
        );
        if (unknown.length > 0) {
          const known = cycles.map((p) => `${p.id} (${p.name})`).join(", ") || "none";
          throw new ToolError(
            `Unknown cycle: ${unknown.join("; ")}. The project's cycles are: ${known}. Use one of their ids, or null for no cycle. Nothing was stored.`,
          );
        }
      }
      // Refused once a revision is approved (CDEN-247): the children are created at most once.
      // An extension (CDEN-250) adds new children only, and only after an approval.
      const proposal = toolError(() =>
        proposeBreakdown(services, {
          projectId: project.id,
          issueKey: key,
          issueNumber: number,
          children,
          extend,
        }),
      );
      const routed = await routeProposal(services, project, proposal, issue.title);
      return {
        issue: key,
        revision: proposal.revision,
        children: proposal.children.length,
        ...(routed.approved
          ? {
              created: routed.createdKeys,
              note: "Approved by the dark factory (recorded as a factory decision): the children were created in the tracker.",
            }
          : {
              note: "Stored in CodeDen and waiting in the inbox for approval. Nothing was written to the tracker. End your turn: you hear back if the person asks for changes.",
            }),
      };
    }
    const ref = { number, key };
    const [documents, phases] = await Promise.all([
      tracker.capabilities.documents && tracker.linkedDocuments
        ? tracker.linkedDocuments(project, ref)
        : [],
      tracker.capabilities.phases && tracker.listPhases ? tracker.listPhases(project) : [],
    ]);
    return {
      issue: {
        key,
        title: issue.title,
        body: issue.body,
        epic: isEpic(issue),
        children: issue.children ?? [],
        checklist: (issue.checklistItems ?? []).map((i) => i.text),
        links: issue.links ?? [],
      },
      documents: documents.map(({ title, url, issueKey, content }) => ({
        title,
        url,
        linkedTo: issueKey,
        content,
      })),
      cycles: phases,
      proposals: breakdownRevisions(services.db, project.id, key),
    };
  },
});
