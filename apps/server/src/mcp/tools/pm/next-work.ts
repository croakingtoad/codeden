import { z } from "zod";
import { defineTool, ToolError } from "../../define";
import { inTrackerProject } from "../github/available";
import { trackerProject } from "../shared/helpers";

/**
 * `next_work` (FR-L12): the shared lifecycle scheduler's suggestion of what to work on next, the
 * same rules the factory picks by. Eligible leaves come in order (priority, then the parent's
 * place, then age); the leaves waiting on something say what. Assisted and Manual modes use it
 * to suggest work, since the factory loop doesn't run there.
 */
export const nextWork = defineTool({
  name: "next_work",
  description:
    "Suggest what to work on next in this project's tracker: the eligible leaf issues (open, not in the backlog, every blocker closed, in the current cycle or none, no canceled parent) in the order to work on them, plus the open leaves that aren't eligible with the reason (waiting on CDEN-7, next cycle, ...). Only for trackers with subtasks, dependencies or cycles.",
  roles: ["pm"],
  scope: "project",
  isAvailable: inTrackerProject,
  input: z.object({
    limit: z.int().min(1).max(100).optional(),
  }),
  handler: async ({ limit = 20 }, { services, projectId }) => {
    const project = trackerProject(services, projectId);
    const s = services.trackerScheduler.schedule(project);
    if (!s) {
      throw new ToolError(
        `${project.name}'s tracker has no subtasks, dependencies or cycles: use list_issues.`,
      );
    }
    const issues = new Map(
      services.github.data.issues(project.id, "open", 10_000).map((i) => [i.number, i]),
    );
    const row = (l: (typeof s.leaves)[number]) => ({
      key: l.key,
      number: l.number,
      title: issues.get(l.number)?.title ?? null,
      url: issues.get(l.number)?.url ?? null,
      priority: issues.get(l.number)?.priority ?? null,
      phase: issues.get(l.number)?.phase?.name ?? null,
    });
    const eligible = s.leaves.filter((l) => l.eligible);
    const waiting = s.leaves.filter(
      (l) => !l.eligible && !l.reasons.some((r) => r.code === "closed"),
    );
    return {
      activePhase: s.activePhase ? { id: s.activePhase.id, name: s.activePhase.name } : null,
      openPhases: s.openPhases.map((p) => ({ id: p.id, name: p.name })),
      eligibleCount: eligible.length,
      eligible: eligible.slice(0, limit).map((l) => ({ rank: l.rank, ...row(l) })),
      waitingCount: waiting.length,
      waiting: waiting
        .slice(0, limit)
        .map((l) => ({ ...row(l), reasons: l.reasons.map((r) => r.text) })),
    };
  },
});
