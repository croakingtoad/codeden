import type { Project, Session } from "@codeden/contracts";
import { z } from "zod";
import type { AppServices } from "../../../services/container";
import { errorMessage, ServiceError } from "../../../services/errors";
import { defineTool, ToolError } from "../../define";
import { projectFor } from "../shared/helpers";
import { inTrackerProject } from "./available";

/** `comment_on_issue` (§8.3): a comment on an issue or a PR conversation. */
export const commentOnIssueTool = defineTool({
  name: "comment_on_issue",
  description:
    "Post a Markdown comment on an issue in your project's tracker, or on a pull request on the code host. Without `number` it goes to your session's issue, else to your session's PR; with `pr` and no `number`, true picks your session's PR and false its issue (refused when the session has none). `number` is an issue number of the tracker (the 12 of CDEN-12, or #12 on GitHub) or a PR number; where issues live outside GitHub and a number is both a synced issue and a PR, pass `pr` to say which (true: the PR, false: the issue). Keep it short and factual; use attach_evidence for screenshots and test output.",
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
        "true: `number` is a pull request on the code host; false: an issue in the tracker. Without `number`: true comments on your session's PR, false on its issue",
      ),
    body: z.string().min(1).max(60_000),
  }),
  handler: async (input, { services, projectId, sessionId }) => {
    const session = sessionId ? services.sessionRepo.find(sessionId)?.session : undefined;
    const project = projectFor(services, projectId);
    const footer =
      session && session.role === "agent" ? `\n\n<sub>CodeDen session \`${session.id}\`</sub>` : "";
    const body = `${input.body}${footer}`;
    const target = await commentTarget(services, project, session, input);
    if (target.kind === "pr") {
      const posted = await services.github.commentOnIssue(project.id, target.number, body);
      return `Commented on PR #${target.number}: ${posted.url}`;
    }
    if (target.key) {
      // An issue the projection lacks: comment by the key the tracker just gave (CDEN-122).
      const tracker = services.trackers.forProject(project);
      if (!tracker) throw new ToolError(`${project.name} has no issue tracker`);
      const posted = await tracker.comment(
        project,
        { number: target.number, key: target.key },
        body,
      );
      return `Commented on ${target.key}: ${posted.url}`;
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
 * that happens to share it (CDEN-113). A number the projection knows only as a PR is first
 * looked up on the tracker, since the issue may not be synced yet: an issue there wins, and a
 * tracker that cannot answer gets a refusal rather than a guess (CDEN-122).
 */
async function commentTarget(
  services: AppServices,
  project: Project,
  session: Session | undefined,
  input: { number?: number; pr?: boolean },
): Promise<{ kind: "issue" | "pr"; number: number; key?: string }> {
  // A project without a code host has no PRs (no session PR, none in the projection), so only
  // an explicit `pr: true` reaches the code host there, and that refuses a local-only project.
  const separate = services.trackers.forProject(project)?.capabilities.nativePrLinking === false;
  if (input.number === undefined) {
    // `pr` chooses between the session's issue and its PR, never silently ignored (CDEN-123).
    if (input.pr === true) {
      if (session?.pr) return { kind: separate ? "pr" : "issue", number: session.pr.number };
      throw new ToolError("Your session has no PR: pass the PR number with pr: true");
    }
    if (input.pr === false) {
      if (session?.issue) return { kind: "issue", number: session.issue.number };
      throw new ToolError("Your session has no issue: pass the issue number");
    }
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
  const key = await trackerIssueKey(services, project, number);
  return key ? { kind: "issue", number, key } : { kind: "pr", number };
}

/**
 * The key of tracker issue `number` when the tracker has it, or null when it answers that it
 * has no such issue. Any other failure (unreachable, signed out) leaves the number ambiguous.
 */
async function trackerIssueKey(
  services: AppServices,
  project: Project,
  number: number,
): Promise<string | null> {
  try {
    return (await services.orchestration.issues.getIssue(project, number)).key;
  } catch (error) {
    if (error instanceof ServiceError && error.status === 404) return null;
    throw new ToolError(
      `Could not check whether ${number} is an issue in ${project.name}'s tracker (${errorMessage(error)}); PR #${number} exists: pass pr: true for the PR or pr: false for the issue`,
    );
  }
}
