import {
  type Automation,
  type AutomationEventName,
  type GithubIssue,
  type GithubNewComment,
  type GithubPr,
  isFactoryMode,
  type Notice,
  type Project,
  type RawEventEnvelope,
  type Session,
  type TrackerKind,
  trackerLogin,
} from "@codeden/contracts";
import { issueVars, prVars, sessionVars, type TemplateVars } from "./prompt";

/** A domain event an automation trigger can match. */
export interface TriggerEvent {
  event: AutomationEventName;
  projectId: string;
  vars: TemplateVars;
  issue?: GithubIssue;
  /** Labels to match `filter.labels` against (an issue's labels, or the ones just added). */
  labels: string[];
  branch: string | null;
  author: string | null;
  /** The session the event is about (session.* events, session-owned PRs). */
  sessionId: string | null;
}

const NOTICE_EVENTS: Partial<Record<Notice["type"], AutomationEventName>> = {
  "session.finished": "session.finished",
  "session.failed": "session.failed",
  "session.needs_input": "session.needs_input",
};

const PR_EVENTS = new Set(["pr.opened", "pr.merged", "pr.checks_failed"]);
/** Issue lifecycle events (FR-L5), derived for trackers with status columns, links or subtasks. */
const LIFECYCLE_EVENTS = new Set([
  "issue.status_changed",
  "issue.unblocked",
  "issue.children_completed",
]);

/**
 * Trigger events from a batch of committed events: issue and PR sync events (`issue.opened`,
 * `issue.labeled`, `issue.commented`, `issue.status_changed`, `issue.unblocked`,
 * `issue.children_completed`, `pr.opened`, `pr.review_requested`, `pr.merged`,
 * `pr.checks_failed`) and session notices
 * (`session.finished`, `session.failed`, `session.needs_input`), which already carry the
 * project and are de-duplicated by the notice store.
 */
export function triggerEvents(
  events: RawEventEnvelope[],
  session: (id: string) => Session | undefined,
): TriggerEvent[] {
  const out: TriggerEvent[] = [];
  for (const e of events) {
    if (LIFECYCLE_EVENTS.has(e.type)) {
      const { issue } = e.payload as { issue: GithubIssue };
      out.push({
        event: e.type as AutomationEventName,
        projectId: issue.projectId,
        vars: issueVars(issue),
        issue,
        labels: issue.labels,
        branch: null,
        author: issue.author,
        sessionId: null,
      });
    } else if (e.type === "issue.opened" || e.type === "issue.labeled") {
      const { issue, added } = e.payload as { issue: GithubIssue; added?: string[] };
      out.push({
        event: e.type,
        projectId: issue.projectId,
        vars: issueVars(issue),
        issue,
        labels: e.type === "issue.labeled" ? (added ?? []) : issue.labels,
        branch: null,
        author: issue.author,
        sessionId: null,
      });
    } else if (e.type === "issue.commented") {
      const { issue, comments } = e.payload as { issue: GithubIssue; comments: GithubNewComment[] };
      // People's comments only: CodeDen's own (triage notes, merge links) never trigger.
      const human = comments.filter((c) => !c.fromCodeden);
      const latest = human.at(-1);
      if (!latest) continue;
      out.push({
        event: "issue.commented",
        projectId: issue.projectId,
        vars: {
          ...issueVars(issue),
          "comment.author": latest.author ?? "",
          "comment.body": latest.body,
          "comment.url": latest.url,
        },
        issue,
        labels: issue.labels,
        branch: null,
        author: latest.author,
        sessionId: null,
      });
    } else if (e.type === "pr.review_requested") {
      const { pr, reviewers } = e.payload as { pr: GithubPr; reviewers: string[] };
      out.push({
        event: "pr.review_requested",
        projectId: pr.projectId,
        vars: { ...prVars(pr), "pr.reviewers": reviewers.join(", ") },
        labels: [],
        branch: pr.headBranch,
        author: pr.author,
        sessionId: pr.sessionId,
      });
    } else if (PR_EVENTS.has(e.type)) {
      const { pr } = e.payload as { pr: GithubPr };
      out.push({
        event: e.type as AutomationEventName,
        projectId: pr.projectId,
        vars: prVars(pr),
        labels: [],
        branch: pr.headBranch,
        author: pr.author,
        sessionId: pr.sessionId,
      });
    } else if (e.type === "notice.created") {
      const { notice } = e.payload as { notice: Notice };
      const event = NOTICE_EVENTS[notice.type];
      if (!event || !notice.projectId || !notice.sessionId) continue;
      const s = session(notice.sessionId);
      if (!s) continue;
      out.push({
        event,
        projectId: notice.projectId,
        vars: sessionVars(s),
        labels: [],
        branch: s.branch,
        author: null,
        sessionId: s.id,
      });
    }
  }
  return out;
}

/**
 * True when `automation`'s event trigger matches `event` (name and filter) in `project`. An
 * `authors` entry is tracker-qualified like trusted authors (FR-ID4); a bare one is a login on
 * the project's tracker (GitHub when it has none). It matches only an author on the same
 * tracker: an issue event's author is a login on the issue's tracker, a pull request's on GitHub.
 */
export function triggerMatches(
  automation: Automation,
  event: TriggerEvent,
  project: TrackerOf,
): boolean {
  const trigger = automation.trigger;
  if (trigger.type !== "event" || trigger.event !== event.event) return false;
  const filter = trigger.filter;
  if (filter?.labels?.length) {
    const wanted = new Set(filter.labels.map((l) => l.toLowerCase()));
    if (!event.labels.some((l) => wanted.has(l.toLowerCase()))) return false;
  }
  if (filter?.branches?.length && !(event.branch && filter.branches.includes(event.branch))) {
    return false;
  }
  if (filter?.authors?.length && !authorMatches(filter.authors, event, project)) return false;
  return true;
}

/** The project's tracker, as far as matching authors needs it. */
type TrackerOf = { tracker: { kind: TrackerKind } | null };

/** Whether `event`'s author is one of `authors`, on the tracker it is a login on. */
function authorMatches(
  authors: readonly string[],
  event: TriggerEvent,
  project: TrackerOf,
): boolean {
  if (!event.author) return false;
  // Events saved before trackers were pluggable carry no tracker: they came from GitHub.
  const on = event.issue?.tracker ?? "github";
  const bare = project.tracker?.kind ?? "github";
  return authors.some((entry) => {
    const { tracker, login } = trackerLogin(entry, bare);
    return tracker === on && login === event.author;
  });
}

/**
 * Loop guard: an automation is never triggered by work it started itself (a `session.finished`
 * automation would otherwise re-trigger on its own session).
 */
export function startedByAutomation(
  automation: Automation,
  event: TriggerEvent,
  session: (id: string) => Session | undefined,
): boolean {
  if (!event.sessionId) return false;
  const s = session(event.sessionId);
  return s?.startedBy.kind === "automation" && s.startedBy.id === automation.id;
}

/**
 * Intake ownership (§10.1): in the software and dark factory the factory loop owns issue intake
 * (new and labelled issues are classified and run through its pipelines). Event automations on
 * `issue.opened` / `issue.labeled` that would triage or start work are skipped there, so an
 * issue is never taken on twice; `message_pm` automations still fire. Manual runs are unaffected.
 */
export function factoryOwnsIntake(
  automation: Automation,
  event: TriggerEvent,
  project: Project,
): boolean {
  if (event.event !== "issue.opened" && event.event !== "issue.labeled") return false;
  return automation.action.type !== "message_pm" && isFactoryMode(project.autonomyMode);
}
