import { z } from "zod";
import { defineTool } from "../../define";
import { inTrackerProject } from "../github/available";
import { trackerProject } from "../shared/helpers";

/** `list_issues` (§8.3). Agents use it too, so they never need tracker credentials (FR-A2). */
export const listIssues = defineTool({
  name: "list_issues",
  description:
    "List this project's issue tracker issues (open by default), optionally by label. Where the tracker has a lifecycle (subtasks, dependencies, cycles), each leaf carries `eligibility`: whether it may be worked on now, its rank in the order to work on it, and why not when it isn't.",
  roles: ["agent", "pm"],
  scope: "project",
  isAvailable: inTrackerProject,
  input: z.object({
    state: z.enum(["open", "closed", "all"]).optional(),
    labels: z.array(z.string()).optional(),
    limit: z.int().min(1).max(100).optional(),
  }),
  handler: async (query, { services, projectId }) => {
    const project = trackerProject(services, projectId);
    const issues = await services.orchestration.issues.listIssues(project, query);
    // FR-L12: the shared scheduler's verdict on each leaf; trackers without a lifecycle
    // (GitHub) list exactly as before (NFR-3).
    const verdicts = services.trackerScheduler.eligibility(project);
    if (!verdicts) return { count: issues.length, issues };
    return {
      count: issues.length,
      issues: issues.map((i) => {
        const v = verdicts.get(i.number);
        return v
          ? {
              ...i,
              eligibility: {
                eligible: v.eligible,
                rank: v.rank,
                reasons: v.reasons.map((r) => r.text),
              },
            }
          : i;
      }),
    };
  },
});

/** `get_issue` (§8.3). Agents use it too (FR-A2). */
export const getIssue = defineTool({
  name: "get_issue",
  description: "One issue from this project's issue tracker with its body and comments.",
  roles: ["agent", "pm"],
  scope: "project",
  isAvailable: inTrackerProject,
  input: z.object({ number: z.int().positive() }),
  handler: async ({ number }, { services, projectId }) =>
    services.orchestration.issues.getIssue(trackerProject(services, projectId), number),
});

/** `triage_issue` (§8.3, §10 issue triage): labels, comment, accept or decline. */
export const triageIssue = defineTool({
  name: "triage_issue",
  description:
    "Record a triage decision on an issue: ready, needs_info, unsafe, out_of_scope or duplicate, with labels to add or remove and an optional comment (close: true for out of scope or duplicates; duplicateOf: the number of the issue it duplicates, required for duplicate where the tracker links issues). Where the tracker has status columns, the issue moves with the decision by itself. Follow the project's policy. When you can't decide, choose needs_info (ask the author the specific questions in the comment) or unsafe (it needs a human decision); don't wait on the user.",
  roles: ["pm"],
  scope: "project",
  isAvailable: inTrackerProject,
  input: z.object({
    number: z.int().positive(),
    decision: z.enum(["ready", "needs_info", "unsafe", "out_of_scope", "duplicate"]),
    labels: z.array(z.string()).optional(),
    removeLabels: z.array(z.string()).optional(),
    comment: z.string().min(1).max(10_000).optional(),
    close: z.boolean().optional(),
    duplicateOf: z.int().positive().optional(),
  }),
  handler: async ({ number, ...triage }, { services, projectId }) =>
    services.orchestration.issues.triageIssue(trackerProject(services, projectId), number, triage),
});

/** `create_issue` (§8.3). Agents file findings with it, not the tracker's CLI (FR-A2). */
export const createIssue = defineTool({
  name: "create_issue",
  description:
    "Create an issue in this project's issue tracker (for planned work: include a work key and acceptance criteria in the body).",
  roles: ["agent", "pm"],
  scope: "project",
  isAvailable: inTrackerProject,
  input: z.object({
    title: z.string().trim().min(1).max(256),
    body: z.string().max(60_000),
    labels: z.array(z.string()).optional(),
  }),
  handler: async (issue, { services, projectId }) =>
    services.orchestration.issues.createIssue(trackerProject(services, projectId), issue),
});
