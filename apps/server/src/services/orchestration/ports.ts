import type {
  Project,
  ScheduledRun,
  TrackerIssue,
  TrackerIssueDetails,
  TriageIssueRequest,
  TriageIssueResult,
} from "@codeden/contracts";
import type { z } from "zod";
import { ServiceError } from "../errors";

/**
 * Seams the orchestration tools call for work owned elsewhere: issues (backed by each project's
 * tracker through `TrackerIssuesPort`) and automations (schedules, runs). The stubs keep the PM
 * tools honest where no implementation is wired into `createServices`.
 */

/** Issue triage input (the PM's `triage_issue`); defaults are applied by the contract. */
export type TriageRequest = z.input<typeof TriageIssueRequest>;

export interface IssueQuery {
  state?: "open" | "closed" | "all";
  labels?: string[];
  limit?: number;
}

export interface NewIssue {
  title: string;
  body: string;
  labels?: string[];
}

/** Issue operations the PM and agent tools need, for any tracker (FR-W4). */
export interface IssuesPort {
  listIssues(project: Project, query: IssueQuery): Promise<TrackerIssue[]>;
  getIssue(project: Project, number: number): Promise<TrackerIssueDetails>;
  triageIssue(project: Project, number: number, triage: TriageRequest): Promise<TriageIssueResult>;
  createIssue(project: Project, issue: NewIssue): Promise<TrackerIssue>;
  /** A comment on an issue (or a GitHub PR conversation), named by `key` (`#12`, `CDEN-12`); pass the tracker's `key` for an issue the projection lacks. */
  comment(
    project: Project,
    number: number,
    body: string,
    key?: string,
  ): Promise<{ key: string; url: string }>;
}

/** Automation scheduling the PM tools and the status digest need (§8.4, §10). */
export interface AutomationPort {
  /** Upcoming runs, soonest first (synchronous: used by every digest). */
  listScheduledRuns(projectId: string | null, limit?: number): ScheduledRun[];
  /** Skip the next occurrence; returns it, or null when nothing is scheduled. */
  skipNextRun(automationId: string, projectId: string): Promise<ScheduledRun | null>;
  pause(automationId: string, projectId: string): Promise<void>;
  resume(automationId: string, projectId: string): Promise<void>;
  cancelQueuedRun(runId: string, projectId: string): Promise<void>;
}

const unavailable = (what: string, code: string) =>
  new ServiceError(503, code, `${what} is not available in this CodeDen build yet.`);

/** Issues stub: every call fails with `issues_unavailable`. */
export class UnavailableIssuesPort implements IssuesPort {
  async listIssues(): Promise<TrackerIssue[]> {
    throw unavailable("Issue tracking", "issues_unavailable");
  }
  async getIssue(): Promise<TrackerIssueDetails> {
    throw unavailable("Issue tracking", "issues_unavailable");
  }
  async triageIssue(): Promise<TriageIssueResult> {
    throw unavailable("Issue tracking", "issues_unavailable");
  }
  async createIssue(): Promise<TrackerIssue> {
    throw unavailable("Issue tracking", "issues_unavailable");
  }
  async comment(): Promise<{ key: string; url: string }> {
    throw unavailable("Issue tracking", "issues_unavailable");
  }
}

/** Automation stub: nothing is scheduled, and schedule changes fail with `automations_unavailable`. */
export class UnavailableAutomationPort implements AutomationPort {
  listScheduledRuns(): ScheduledRun[] {
    return [];
  }
  async skipNextRun(): Promise<ScheduledRun | null> {
    throw unavailable("Automation scheduling", "automations_unavailable");
  }
  async pause(): Promise<void> {
    throw unavailable("Automation scheduling", "automations_unavailable");
  }
  async resume(): Promise<void> {
    throw unavailable("Automation scheduling", "automations_unavailable");
  }
  async cancelQueuedRun(): Promise<void> {
    throw unavailable("Automation scheduling", "automations_unavailable");
  }
}
