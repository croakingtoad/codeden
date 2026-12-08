import type { Project, Session } from "@codeden/contracts";
import { z } from "zod";
import type { AppServices } from "../../../services/container";
import { issueRef } from "../../../services/trackers/refs";
import type {
  IssueTracker,
  TrackerChecklistItem,
  TrackerRef,
} from "../../../services/trackers/types";
import { defineTool, type ToolAvailabilityContext, ToolError } from "../../define";
import { projectFor } from "../shared/helpers";

/**
 * Listed only for callers in a project whose tracker has checklists (FR-L9): itsaplan, not
 * GitHub Issues. Without a caller context it stays listed, like the other issue tools.
 */
export function inChecklistProject(
  services: AppServices,
  caller?: ToolAvailabilityContext,
): boolean {
  if (!caller) return true;
  if (!caller.projectId) return false;
  try {
    return checklistTracker(services, services.projects.get(caller.projectId)) !== null;
  } catch {
    return false;
  }
}

/** The project's tracker when it can tick checklist items; null otherwise. */
function checklistTracker(services: AppServices, project: Project): IssueTracker | null {
  const tracker = services.trackers.forProject(project);
  return tracker?.capabilities.checklists && tracker.setChecklistItem ? tracker : null;
}

/**
 * `update_checklist` (FR-L9): read or tick the checklist items (acceptance criteria) of an
 * issue, through the tracker's `setChecklistItem`. The tracker refuses to complete an issue with
 * open items (FR-W2), so an agent ticks the items it satisfied before it finishes.
 */
export const updateChecklistTool = defineTool({
  name: "update_checklist",
  description:
    "Read or tick the checklist items (acceptance criteria) of an issue in your project's tracker. Without `items` it lists them with their ids. With `items` it sets each one done or not done, by id, and returns the updated checklist. Without `number` it acts on your session's issue; an agent may act only on its own issue, and only the PM may pass `number` for another issue in the project. Tick only the items your work satisfies, before you finish: the tracker won't complete an issue whose checklist still has open items.",
  roles: ["agent", "pm"],
  scope: "project",
  isAvailable: inChecklistProject,
  input: z.object({
    number: z
      .int()
      .positive()
      .optional()
      .describe(
        "Issue number in the tracker (the 12 of CDEN-12); defaults to your session's issue. PM only: an agent may give only its own issue's number",
      ),
    items: z
      .array(
        z.object({
          id: z.string().min(1).describe("The item's id, as this tool lists it"),
          done: z.boolean().default(true).describe("true ticks the item, false unticks it"),
        }),
      )
      .max(100)
      .optional()
      .describe("Items to set; omit to only list the checklist"),
  }),
  handler: async (input, { services, projectId, sessionId, role }) => {
    const project = projectFor(services, projectId);
    const tracker = checklistTracker(services, project);
    if (!tracker?.setChecklistItem) {
      throw new ToolError(`${project.name}'s issue tracker has no checklists`);
    }
    const session = sessionId ? services.sessionRepo.find(sessionId)?.session : undefined;
    // Only the PM names any issue; everyone else is held to its own (FR-L9, CDEN-169).
    const asked =
      role === "pm"
        ? targetRef(services, project, session, input.number)
        : ownIssueRef(services, project, session, input.number);
    // The tracker's own key: the projection may not have the issue yet (its ref reads `#N`).
    const issue = await tracker.getIssue(project, asked);
    const ref: TrackerRef = { number: asked.number, key: issue.key };
    const before = issue.checklistItems ?? [];
    const changes = input.items ?? [];
    for (const change of changes) {
      if (!before.some((item) => item.id === change.id)) {
        throw new ToolError(
          `${ref.key} has no checklist item ${change.id}. Call update_checklist without items for the ids`,
        );
      }
    }
    for (const change of changes) {
      const item = before.find((i) => i.id === change.id);
      if (item && item.done !== change.done) {
        await tracker.setChecklistItem(project, ref, change.id, change.done);
      }
    }
    const after = changes.length > 0 ? await checklistOf(tracker, project, ref) : before;
    return formatChecklist(ref, after);
  },
});

/** The issue the tool acts on: `number`, else the session's issue. */
function targetRef(
  services: AppServices,
  project: Project,
  session: Session | undefined,
  number: number | undefined,
): TrackerRef {
  if (number !== undefined) return issueRef(services.github.data, project.id, number);
  const issue = session?.issue;
  if (!issue) throw new ToolError("Your session has no issue: pass the issue number");
  return sessionIssueRef(services, project, issue);
}

/**
 * The issue an agent acts on: its session's own, and only that one. Any other `number` is refused
 * before the tracker is asked, so one leaf's agent can't satisfy another's completion gate (FR-W2).
 */
function ownIssueRef(
  services: AppServices,
  project: Project,
  session: Session | undefined,
  number: number | undefined,
): TrackerRef {
  const issue = session?.issue;
  if (!issue) {
    throw new ToolError(
      "Your session has no issue: an agent may read or tick only its own issue's checklist",
    );
  }
  const own = sessionIssueRef(services, project, issue);
  if (number !== undefined && number !== issue.number) {
    throw new ToolError(
      `You may read or tick only your session's issue, ${own.key}: omit number to act on it`,
    );
  }
  return own;
}

function sessionIssueRef(
  services: AppServices,
  project: Project,
  issue: NonNullable<Session["issue"]>,
): TrackerRef {
  return issue.key
    ? { number: issue.number, key: issue.key }
    : issueRef(services.github.data, project.id, issue.number);
}

async function checklistOf(
  tracker: IssueTracker,
  project: Project,
  ref: TrackerRef,
): Promise<TrackerChecklistItem[]> {
  return (await tracker.getIssue(project, ref)).checklistItems ?? [];
}

function formatChecklist(ref: TrackerRef, items: TrackerChecklistItem[]): string {
  if (items.length === 0) return `${ref.key} has no checklist items.`;
  const done = items.filter((i) => i.done).length;
  return [
    `${ref.key} checklist: ${done} of ${items.length} done.`,
    ...items.map((i) => `- [${i.done ? "x" : " "}] ${i.text} (id ${i.id})`),
  ].join("\n");
}
