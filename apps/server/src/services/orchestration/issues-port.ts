import {
  CreateGithubIssueRequest,
  type Project,
  TrackerIssue,
  type TrackerIssueDetails,
  TriageIssueRequest,
  type TriageIssueResult,
  trackerOptions,
} from "@codeden/contracts";
import { badRequest, conflict } from "../errors";
import type { GithubStore } from "../github/store";
import { issueRef } from "../trackers/refs";
import type { TrackerRegistry } from "../trackers/registry";
import type { TrackerStatusMoves } from "../trackers/status-moves";
import type { IssueTracker, TrackerRef } from "../trackers/types";
import type { IssueQuery, IssuesPort, NewIssue, TriageRequest } from "./ports";

/** Asked of the author when triage says `needs_info` without saying what is missing. */
const NEEDS_INFO_COMMENT =
  "CodeDen needs more information before this issue can be worked on. Please add the details that are missing: what should happen, where, and how to tell it is done.";

/** The orchestration `IssuesPort` over each project's tracker (§8.3 PM issue tools, FR-W4). */
export class TrackerIssuesPort implements IssuesPort {
  constructor(
    private readonly trackers: TrackerRegistry,
    /** The issue projection (`tracker_issues`), whichever tracker fills it. */
    private readonly store: Pick<GithubStore, "issues" | "issue">,
    /** The §5.2 status moves, for trackers with status columns. */
    private readonly moves?: TrackerStatusMoves,
  ) {}

  /** Issues from the projection (synced in the background); `labels` must all match. */
  async listIssues(project: Project, query: IssueQuery): Promise<TrackerIssue[]> {
    this.tracker(project);
    const limit = query.limit ?? 100;
    const all = this.store.issues(
      project.id,
      query.state ?? "open",
      query.labels?.length ? 500 : limit,
    );
    const wanted = query.labels ?? [];
    return all.filter((i) => wanted.every((l) => i.labels.includes(l))).slice(0, limit);
  }

  /** One issue, fresh from the tracker, with its latest comments. */
  getIssue(project: Project, number: number): Promise<TrackerIssueDetails> {
    return this.tracker(project).getIssue(project, this.ref(project, number));
  }

  /**
   * Apply a triage decision (§10): labels and comment, then the status. A tracker with status
   * columns moves by the decision (plan §5.2, `triageMove`); any other closes when `close` asks.
   */
  async triageIssue(
    project: Project,
    number: number,
    triage: TriageRequest,
  ): Promise<TriageIssueResult> {
    const req = TriageIssueRequest.parse(triage);
    const tracker = this.tracker(project);
    // A tracker that links issues needs the original, or the duplicate is canceled unlinked.
    if (req.decision === "duplicate" && !req.duplicateOf && tracker.link) {
      throw badRequest(
        "A duplicate needs duplicateOf: the number of the issue it repeats",
        "duplicate_without_original",
      );
    }
    const ref = this.ref(project, number);
    if (tracker.capabilities.labels && (req.labels.length > 0 || req.removeLabels.length > 0)) {
      // A project set to skip missing labels (FR-F1) gets none created, as in the factory port.
      const missing = tracker.capabilities.createLabels
        ? trackerOptions(project.tracker).missingLabels
        : "skip";
      await tracker.setLabels(
        project,
        ref,
        { add: req.labels, remove: req.removeLabels },
        { missing },
      );
    }
    const columns = this.moves?.columnsTracker(project) ?? null;
    const text =
      req.comment ?? (columns && req.decision === "needs_info" ? NEEDS_INFO_COMMENT : undefined);
    const comment = text ? await tracker.comment(project, ref, text) : null;
    if (columns && this.moves) {
      await this.triageMove(project, columns, ref, req);
    } else if (req.close) {
      const close = () =>
        tracker.setStatus(project, ref, req.decision === "ready" ? "completed" : "canceled");
      await (this.moves ? this.moves.serialize(project.id, ref.number, close) : close());
    }
    // Re-read so the result (and the projection) carry the comment and the new state.
    const issue = TrackerIssue.parse(await tracker.getIssue(project, ref));
    return {
      issue,
      decision: req.decision,
      commentUrl: comment?.url ?? null,
      closed: issue.state === "closed",
    };
  }

  /**
   * The plan §5.2 move for a decision: `ready` → unstarted, only out of the backlog (a Triage
   * column is a backlog one); `needs_info` stays where it is (with its comment); `unsafe` and
   * `out_of_scope` → canceled; `duplicate` → a `duplicates` link to `duplicateOf`, then canceled.
   */
  private async triageMove(
    project: Project,
    tracker: IssueTracker,
    ref: TrackerRef,
    req: TriageIssueRequest,
  ): Promise<void> {
    const moves = this.moves;
    if (!moves) return;
    switch (req.decision) {
      case "ready":
        await moves.move(project, ref, "unstarted", { onlyFrom: ["backlog"] });
        return;
      case "needs_info":
        return;
      case "duplicate":
        if (req.duplicateOf && tracker.link) {
          await tracker.link(project, ref, { duplicates: this.ref(project, req.duplicateOf) });
        }
        await moves.move(project, ref, "canceled");
        return;
      default:
        await moves.move(project, ref, "canceled");
    }
  }

  createIssue(project: Project, issue: NewIssue): Promise<TrackerIssue> {
    const { title, body, labels } = CreateGithubIssueRequest.parse(issue);
    return this.tracker(project).createIssue(project, { title, body, labels });
  }

  async comment(
    project: Project,
    number: number,
    body: string,
    key?: string,
  ): Promise<{ key: string; url: string }> {
    const ref = key ? { number, key } : this.ref(project, number);
    const posted = await this.tracker(project).comment(project, ref, body);
    return { key: ref.key, url: posted.url };
  }

  private tracker(project: Project): IssueTracker {
    const tracker = this.trackers.forProject(project);
    if (!tracker) throw conflict(`${project.name} has no issue tracker`, "no_issue_tracker");
    return tracker;
  }

  private ref(project: Project, number: number): TrackerRef {
    return issueRef(this.store, project.id, number);
  }
}
