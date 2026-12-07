import {
  type GithubPr,
  type InboxItem,
  type IssueRef,
  type LeafEligibility,
  type Project,
  type RawEventEnvelope,
  type TrackerIssue,
  type TrackerPhase,
  trackerOptions,
} from "@codeden/contracts";
import type { EventStore } from "../../events/store";
import { ServiceError } from "../errors";
import type { GithubStore } from "../github/store";
import type { InboxService } from "../inbox-service";
import type { NoticeDraft } from "../orchestration/notices";
import { dayKey } from "../usage/aggregate";
import type { TrackerRegistry } from "./registry";
import { isLeaf, issueKey, type Schedule, schedule, usesScheduler } from "./scheduler";

/** How many issues one schedule reads: every issue of a large project, open and closed. */
const ISSUE_LIMIT = 10_000;

export interface LifecycleSchedulerDeps {
  /** Issue events, once `start` subscribes. */
  events?: Pick<EventStore, "subscribe">;
  trackers: Pick<TrackerRegistry, "forProject">;
  projects: { get(id: string): Project };
  store: Pick<GithubStore, "issues" | "phases" | "prs">;
  inbox: Pick<InboxService, "find" | "put">;
  /** Record a PM notice (`OrchestrationService.notify`); wakes the PM when `wake`. */
  notify: (draft: NoticeDraft, wake: boolean) => void;
  /** Spend (USD) since a local day of some sessions (`UsageService.spendSince`). */
  spend?: (day: string, projectId: string, sessionIds: ReadonlySet<string>) => number;
  /** The zone `spend` counts its days in (`UsageService.timezone`); the system zone otherwise. */
  timeZone?: () => string;
  now?: () => Date;
  log?: (msg: string) => void;
}

/**
 * The shared lifecycle scheduler (FR-L12) as a service. `schedule` answers which leaves of a
 * project are eligible and in which order, for the PM's tools in every mode and for the factory
 * (PR E). Following issue events, it prompts the PM when a leaf is unblocked and, when every leaf
 * of the active phase is closed, sends the phase summary to the PM's digest and the inbox
 * (FR-F6). Projects whose tracker has no lifecycle (GitHub) are left alone (NFR-3).
 */
export class LifecycleScheduler {
  private unsubscribe: (() => void) | null = null;
  /** Projects with a phase-close check queued, so a burst of events checks once. */
  private readonly pending = new Set<string>();

  constructor(private readonly deps: LifecycleSchedulerDeps) {}

  start(): void {
    this.unsubscribe ??= this.deps.events?.subscribe((events) => this.onEvents(events)) ?? null;
  }

  stop(): void {
    this.unsubscribe?.();
    this.unsubscribe = null;
  }

  /** The project's schedule, or null when its tracker has no lifecycle. */
  schedule(project: Project): Schedule | null {
    const tracker = this.deps.trackers.forProject(project);
    if (!tracker || !usesScheduler(tracker.capabilities)) return null;
    const options = trackerOptions(project.tracker);
    return schedule({
      issues: this.deps.store.issues(project.id, "all", ISSUE_LIMIT),
      phases: tracker.capabilities.phases ? this.deps.store.phases(project.id) : [],
      options,
      now: this.now(),
    });
  }

  /** Each leaf's verdict by issue number, or null when the tracker has no lifecycle. */
  eligibility(project: Project): Map<number, LeafEligibility> | null {
    const s = this.schedule(project);
    return s ? new Map(s.leaves.map((l) => [l.number, l])) : null;
  }

  onEvents(events: RawEventEnvelope[]): void {
    for (const e of events) {
      if (!e.type.startsWith("issue.")) continue;
      const issue = (e.payload as { issue?: TrackerIssue }).issue;
      if (!issue?.projectId) continue;
      try {
        if (e.type === "issue.unblocked") {
          this.onUnblocked(issue, (e.payload as { by: string }).by);
        }
      } catch (error) {
        this.deps.log?.(`lifecycle scheduler: ${(error as Error).message}`);
      }
      this.queuePhaseCheck(issue.projectId);
    }
  }

  /** Check now whether the project's open phases closed (tests; events queue it). */
  checkPhases(projectId: string): void {
    const project = this.project(projectId);
    if (!project) return;
    const s = this.schedule(project);
    if (!s) return;
    const issues = this.deps.store.issues(project.id, "all", ISSUE_LIMIT);
    for (const phase of s.completedPhases) {
      const at = s.openPhases.indexOf(phase);
      const next = s.openPhases[at + 1] ?? null;
      this.closePhase(project, phase, next, issues);
    }
  }

  private queuePhaseCheck(projectId: string): void {
    if (this.pending.has(projectId)) return;
    this.pending.add(projectId);
    setImmediate(() => {
      this.pending.delete(projectId);
      try {
        this.checkPhases(projectId);
      } catch (error) {
        this.deps.log?.(`lifecycle scheduler: phase check: ${(error as Error).message}`);
      }
    });
  }

  private onUnblocked(issue: TrackerIssue, by: string): void {
    const project = this.project(issue.projectId);
    if (!project) return;
    const verdict = this.eligibility(project)?.get(issue.number);
    // Not a leaf (an epic is unblocked too), or no lifecycle: nothing for the PM to start.
    if (!verdict) return;
    if (verdict.reasons.some((r) => r.code === "closed")) return;
    const key = issueKey(issue);
    this.deps.notify(
      {
        id: `issue.unblocked:${project.id}:${key}:${by}`,
        type: "issue.unblocked",
        projectId: project.id,
        target: "pm",
        sessionId: null,
        title: verdict.eligible
          ? `${key} is unblocked and eligible: ${issue.title}`
          : `${key} is unblocked (${verdict.reasons.map((r) => r.text).join("; ")}): ${issue.title}`,
        data: {
          issue: issueRef(issue),
          by,
          eligible: verdict.eligible,
          reasons: verdict.reasons.map((r) => r.text),
        },
      },
      // Only an eligible leaf is work the PM can suggest now; the rest ride along.
      verdict.eligible,
    );
  }

  /** Raise the phase's summary once (its inbox item is the record that it was sent). */
  private closePhase(
    project: Project,
    phase: TrackerPhase,
    next: TrackerPhase | null,
    issues: TrackerIssue[],
  ): void {
    const inboxId = `inbox:phase-closed:${project.id}:${phase.id}`;
    if (this.deps.inbox.find(inboxId)) return;
    const summary = this.summarize(project, phase, issues);
    const nextLine = next
      ? `Next phase: ${next.name} (its leaves are eligible now).`
      : "No next phase is open yet.";
    const text = [
      `${phase.name} is complete: ${summary.closedLeaves} leaves closed.`,
      `Merged PRs: ${summary.mergedPrs.length ? summary.mergedPrs.map((p) => `#${p.number}${p.title ? ` ${p.title}` : ""}`).join(", ") : "none"}.`,
      `Follow-ups: ${summary.followUps.length ? summary.followUps.map((i) => `${i.key ?? `#${i.number}`}${i.title ? ` ${i.title}` : ""}`).join(", ") : "none"}.`,
      `Spend: $${summary.spendUsd.toFixed(2)}.`,
      nextLine,
    ].join("\n");
    const now = this.now().toISOString();
    const item: InboxItem = {
      id: inboxId,
      kind: "automation_result",
      status: "open",
      priority: "low",
      notify: "automation",
      title: `${project.name}: ${phase.name} complete`,
      body: text,
      projectId: project.id,
      sessionId: null,
      threadId: null,
      itemId: null,
      requestId: null,
      issue: null,
      pr: null,
      automationRunId: null,
      createdAt: now,
      updatedAt: now,
      resolvedAt: null,
      resolution: null,
    };
    this.deps.inbox.put(item);
    this.deps.notify(
      {
        id: `phase.closed:${project.id}:${phase.id}`,
        type: "phase.closed",
        projectId: project.id,
        target: "pm",
        sessionId: null,
        title: `${phase.name} complete: ${summary.closedLeaves} leaves closed, ${summary.mergedPrs.length} PRs merged`,
        data: {
          phase: { id: phase.id, name: phase.name },
          ...summary,
          nextPhase: next ? { id: next.id, name: next.name } : null,
        },
      },
      true,
    );
  }

  private summarize(project: Project, phase: TrackerPhase, issues: TrackerIssue[]) {
    const leaves = issues.filter((i) => isLeaf(i) && i.phase?.id === phase.id);
    const numbers = new Set(leaves.map((l) => l.number));
    const sessions = new Set(leaves.flatMap((l) => l.sessionIds ?? []));
    const merged = this.deps.store
      .prs(project.id, "closed", ISSUE_LIMIT)
      .filter(
        (pr: GithubPr) =>
          pr.state === "merged" &&
          ((pr.sessionId !== null && sessions.has(pr.sessionId)) ||
            pr.linkedIssues.some((n) => numbers.has(n))),
      );
    const since = phase.startsAt ? Date.parse(phase.startsAt) : Number.NEGATIVE_INFINITY;
    const followUps = issues.filter(
      (i) =>
        i.state === "open" && !i.phase && i.createdAt !== null && Date.parse(i.createdAt) >= since,
    );
    // `spend` takes a local day: the phase start's day in the usage zone, not its UTC date.
    const day = phase.startsAt ? dayKey(phase.startsAt, this.timeZone()) : "1970-01-01";
    return {
      closedLeaves: leaves.length,
      mergedPrs: merged.map((pr) => ({
        number: pr.number,
        url: pr.url,
        state: pr.state,
        title: pr.title,
      })),
      followUps: followUps.map(issueRef),
      spendUsd: sessions.size > 0 ? (this.deps.spend?.(day, project.id, sessions) ?? 0) : 0,
    };
  }

  /** The project, or null when it was deleted; any other failure throws, for the caller to log. */
  private project(id: string): Project | null {
    try {
      return this.deps.projects.get(id);
    } catch (error) {
      if (error instanceof ServiceError && error.code === "project_not_found") return null;
      throw error;
    }
  }

  private timeZone(): string {
    return this.deps.timeZone?.() ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  }

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }
}

function issueRef(issue: TrackerIssue): IssueRef {
  return {
    number: issue.number,
    url: issue.url,
    title: issue.title,
    ...(issue.key ? { key: issue.key } : {}),
    tracker: issue.tracker,
  };
}
