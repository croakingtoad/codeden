import type { Project, Session } from "@codeden/contracts";
import { z } from "zod";
import type { AppServices } from "../../../services/container";
import { defineTool, ToolError } from "../../define";
import { projectFor } from "../shared/helpers";
import { inTrackerProject } from "./available";

/** `comment_on_issue` (§8.3): a comment on an issue or a PR conversation. */
export const commentOnIssueTool = defineTool({
  name: "comment_on_issue",
  description:
    "Post a Markdown comment on an issue in your project's tracker, or on a pull request on the code host. Without `number` it goes to your session's issue, else to your session's PR. `number` is an issue number of the tracker (the 12 of CDEN-12, or #12 on GitHub) or a PR number; where issues live outside GitHub and a number is both a synced issue and a PR, pass `pr` to say which (true: the PR, false: the issue). Keep it short and factual; use attach_evidence for screenshots and test output.",
  roles: ["agent", "pm"],
  scope: "project",
  isAvailable: inTrackerProject,
  input: z.object({
    number: z
      .int()
      .positive()
      .optional()
      .describe(
        "Issue number in the tracker, or PR number; defaults to your session's issue, then PR",
      ),
    pr: z
      .boolean()
      .optional()
      .describe(
        "true: `number` is a pull request on the code host; false: an issue in the tracker",
      ),
    body: z.string().min(1).max(60_000),
  }),
  handler: async (input, { services, projectId, sessionId }) => {
    const session = sessionId ? services.sessionRepo.find(sessionId)?.session : undefined;
    const project = projectFor(services, projectId);
    const footer =
      session && session.role === "agent" ? `\n\n<sub>CodeDen session \`${session.id}\`</sub>` : "";
    const body = `${input.body}${footer}`;
    const target = commentTarget(services, project, session, input);
    if (target.kind === "pr") {
      const posted = await services.github.commentOnIssue(project.id, target.number, body);
      return `Commented on PR #${target.number}: ${posted.url}`;
    }
    const comment = await services.orchestration.issues.comment(project, target.number, body);
    return `Commented on ${comment.key}: ${comment.url}`;
  },
});

/**
 * Where a comment goes. A tracker the code host links PRs to natively (GitHub Issues) shares
 * one number space with the PRs, so every number goes through the tracker, as it always has.
 * Any other tracker numbers its issues on its own, so a PR number (the session's PR, or one the
 * projection knows as a PR) is commented on the PR on the code host, never on the tracker issue
 * that happens to share it (CDEN-113).
 */
function commentTarget(
  services: AppServices,
  project: Project,
  session: Session | undefined,
  input: { number?: number; pr?: boolean },
): { kind: "issue" | "pr"; number: number } {
  // A project without a code host has no PRs (no session PR, none in the projection), so only
  // an explicit `pr: true` reaches the code host there, and that refuses a local-only project.
  const separate = services.trackers.forProject(project)?.capabilities.nativePrLinking === false;
  if (input.number === undefined) {
    if (session?.issue) return { kind: "issue", number: session.issue.number };
    if (session?.pr) return { kind: separate ? "pr" : "issue", number: session.pr.number };
    throw new ToolError("Pass the issue or PR number");
  }
  const number = input.number;
  if (!separate) return { kind: "issue", number };
  if (input.pr !== undefined) return { kind: input.pr ? "pr" : "issue", number };
  const isPr = services.github.data.pr(project.id, number) !== undefined;
  if (!isPr) return { kind: "issue", number };
  if (services.github.data.issue(project.id, number) !== undefined) {
    throw new ToolError(
      `${number} is both an issue in ${project.name}'s tracker and PR #${number}: pass pr: true for the PR or pr: false for the issue`,
    );
  }
  return { kind: "pr", number };
}
