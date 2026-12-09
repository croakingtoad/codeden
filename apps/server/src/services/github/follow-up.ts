import type { GithubPr, Project, RawEventEnvelope, Session } from "@codeden/contracts";
import { errorMessage } from "../errors";
import type { InboxService } from "../inbox-service";
import { type RunnerDeps, runnerErrorCode, runnerForSession } from "../runner-port";
import type { SessionRepo } from "../sessions/repo";
import { type IssueKeys, issueRef } from "../trackers/refs";
import {
  CHECKLIST_STILL_OPEN_MARKER,
  checklistStillOpen,
  type IssueSerializer,
} from "../trackers/status-moves";
import type { TrackerRef } from "../trackers/types";
import { TrackerChecklistOpenError } from "../trackers/types";
import { prClosingText } from "./graphql";
import type { PrIssueTracker } from "./pull-requests";

export interface FollowUpDeps extends RunnerDeps {
  repo: SessionRepo;
  inbox: InboxService;
  /** A project's issue tracker, or null when it has none (no issue to comment on). */
  issuesOf: (projectId: string) => PrIssueTracker | null;
  /** The issue projection, for the keys of linked issues. */
  store: IssueKeys;
  /**
   * Runs the completion in the issue's status-move chain (`TrackerStatusMoves.serialize`), so a
   * factory give-up racing the merge can't reopen the issue (CDEN-154). Without it, runs at once.
   */
  serialize?: IssueSerializer;
  log?: (message: string) => void;
}

/** Statuses where no turn is in flight, so a merged session can be closed. */
const SETTLED = new Set(["idle", "interrupted", "created", "queued"]);

/**
 * Keeps sessions in step with their PRs (§9): every `pr.*` event updates the session's PR link,
 * and `pr.merged` marks the session done (stopping its idle provider process) and comments on
 * the linked issues. Runs after commit, never inside the store's notification.
 */
export class PrFollowUp {
  constructor(private readonly deps: FollowUpDeps) {}

  onEvents(events: RawEventEnvelope[]): void {
    for (const e of events) {
      if (!e.type.startsWith("pr.")) continue;
      const { pr } = e.payload as { pr: GithubPr };
      if (!pr.sessionId) continue;
      setImmediate(() => {
        this.handle(e.type, pr).catch((error: unknown) =>
          this.deps.log?.(`github follow-up for PR #${pr.number}: ${errorMessage(error)}`),
        );
      });
    }
  }

  /** Exposed for tests: apply one PR event to its session. */
  async handle(type: string, pr: GithubPr): Promise<void> {
    const sessionId = pr.sessionId;
    const found = sessionId ? this.deps.repo.find(sessionId) : undefined;
    if (!found) return;
    const ref = { number: pr.number, url: pr.url, state: pr.state, title: pr.title };
    const linkChanged = (s: Session) =>
      !s.pr || s.pr.number !== ref.number || s.pr.state !== ref.state || s.pr.title !== ref.title;
    if (type !== "pr.merged") {
      this.deps.repo.update(found.session.id, (s) => (linkChanged(s) ? { ...s, pr: ref } : s));
      return;
    }
    const session = found.session;
    const closeIt = SETTLED.has(session.status);
    if (closeIt) await this.stopProcess(session.id);
    const updated = this.deps.repo.update(session.id, (s) => {
      // The provider exit we just caused may already have marked it `stopped`; merged wins.
      if (closeIt && s.status !== "failed" && s.status !== "completed") {
        return { ...s, pr: ref, status: "completed", endedAt: new Date().toISOString() };
      }
      return linkChanged(s) ? { ...s, pr: ref } : s;
    });
    if (closeIt) this.deps.inbox.dismissRequestsForSession(session.id, "pull request merged");
    await this.linkBack(updated, pr);
  }

  private async stopProcess(sessionId: string): Promise<void> {
    try {
      await runnerForSession(this.deps, sessionId).request(
        { name: "session.stop", sessionId },
        15_000,
      );
    } catch (error) {
      const code = runnerErrorCode(error);
      if (code !== "unknown_session" && code !== "runner_unavailable") {
        this.deps.log?.(`github follow-up: stopping ${sessionId}: ${errorMessage(error)}`);
      }
    }
  }

  /**
   * Link the merged PR back to the issues it resolved. A tracker the code host links natively
   * (GitHub Issues) already closed them: each linked issue, and the session's, gets a comment.
   * Any other tracker reads the PR's closing references itself (`parseClosingRefs`: Fixes,
   * Closes, Resolves; never Refs or Part of), and each issue it names is completed and commented.
   */
  private async linkBack(session: Session, pr: GithubPr): Promise<void> {
    const issues = this.deps.issuesOf(pr.projectId);
    if (!issues) return;
    const { project, tracker } = issues;
    const label = session.title ? `${session.title} (\`${session.id}\`)` : `\`${session.id}\``;
    if (!tracker.capabilities.nativePrLinking) {
      await this.resolveThroughTracker(issues, pr, label);
      return;
    }
    const numbers = new Set(pr.linkedIssues);
    if (session.issue) numbers.add(session.issue.number);
    for (const number of numbers) {
      await tracker.comment(
        project,
        issueRef(this.deps.store, project.id, number),
        `Resolved by #${pr.number}, merged${pr.mergedAt ? ` at ${pr.mergedAt}` : ""}.\n\n<sub>CodeDen session ${label}</sub>`,
      );
    }
  }

  /**
   * Complete and comment on each issue of this project the PR's closing references name (its
   * title, commit headlines and the body's closing lines). The code host's own `Fixes #N` links
   * are not this tracker's and are never acted on. An issue already completed (the tracker's own
   * git integration may have linked the PR too) is not completed again, and the comment is
   * posted once per PR: a recent comment carrying the PR's URL (the factory's merge comment, or an
   * earlier "Resolved by") is left alone. The checklist-still-open notice names the URL too but does
   * not count, so "Resolved by" still follows once the checklist is closed (CDEN-141).
   */
  private async resolveThroughTracker(
    { project, tracker }: PrIssueTracker,
    pr: GithubPr,
    label: string,
  ): Promise<void> {
    const keys = new Set(tracker.parseClosingRefs(prClosingText(pr)).map((k) => k.toUpperCase()));
    for (const key of keys) {
      const ref = this.projectRef(project, key);
      if (!ref) {
        this.deps.log?.(`github follow-up for PR #${pr.number}: ${key} is not an issue here`);
        continue;
      }
      const resolve = () => this.resolveIssue(project, tracker, ref, pr, label);
      try {
        await (this.deps.serialize
          ? this.deps.serialize(project.id, ref.number, resolve)
          : resolve());
      } catch (error) {
        this.deps.log?.(`github follow-up for PR #${pr.number}: ${key}: ${errorMessage(error)}`);
      }
    }
  }

  private async resolveIssue(
    project: Project,
    tracker: PrIssueTracker["tracker"],
    ref: TrackerRef,
    pr: GithubPr,
    label: string,
  ): Promise<void> {
    const current = await tracker.getIssue(project, ref);
    if (current.state !== "closed") {
      try {
        await tracker.setStatus(project, ref, "completed");
      } catch (error) {
        if (!(error instanceof TrackerChecklistOpenError)) throw error;
        // Never forced (FR-W2): it stays started, with a comment and an inbox item.
        const reason = `[#${pr.number}](${pr.url}) was merged`;
        await checklistStillOpen(this.deps.inbox, project, tracker, ref, reason);
        return;
      }
    }
    // Any comment naming the URL counts, except the checklist-still-open notice (CDEN-141).
    const named = (body: string) =>
      body.includes(pr.url) && !body.includes(CHECKLIST_STILL_OPEN_MARKER);
    if (current.recentComments.some((c) => named(c.body))) return;
    await tracker.comment(
      project,
      ref,
      `Resolved by [#${pr.number}](${pr.url}), merged${pr.mergedAt ? ` at ${pr.mergedAt}` : ""}.\n\n<sub>CodeDen session ${label}</sub>`,
    );
  }

  /**
   * The ref of this project's issue with the key (`CDEN-12`). The projection's key must match, so
   * another project's `OTHER-12` never names this one's #12. An issue the projection lacks yet
   * (created after the last sync, CDEN-114) is still this project's when the key's prefix is the
   * tracker's project key; null otherwise.
   */
  private projectRef(project: Project, key: string): TrackerRef | null {
    const match = /^(.+)-(\d+)$/.exec(key);
    const number = Number(match?.[2]);
    if (!match || !Number.isSafeInteger(number) || number <= 0) return null;
    const found = this.deps.store.issue(project.id, number);
    if (found) return found.key.toUpperCase() === key ? { number, key: found.key } : null;
    const own = trackerIssuePrefixes(project);
    return own.includes(match[1] ?? "") ? { number, key } : null;
  }
}

/**
 * The prefixes of this project's issue keys in its tracker: its project key, and the key part of
 * its `<team>.<key>` ref; upper-cased. Empty for a tracker configured without one.
 */
function trackerIssuePrefixes(project: Project): string[] {
  const tracker = project.tracker;
  if (!tracker || !("projectKey" in tracker)) return [];
  const prefixes = [tracker.projectKey];
  if (tracker.projectRef)
    prefixes.push(tracker.projectRef.slice(tracker.projectRef.lastIndexOf(".") + 1));
  return prefixes.map((p) => p.toUpperCase());
}
