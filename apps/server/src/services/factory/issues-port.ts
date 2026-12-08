import {
  type GitHubIssueRef,
  type GithubIssue,
  type Project,
  trackerOptions,
} from "@codeden/contracts";
import { conflict, errorMessage } from "../errors";
import type { GithubService } from "../github/github-service";
import * as people from "../trackers/github/people";
import { issueRef } from "../trackers/refs";
import type { TrackerRegistry } from "../trackers/registry";
import { filingPhase } from "../trackers/scheduler";
import type {
  Commenter,
  IssueAuthor,
  IssueTracker,
  LinkedDocument,
  TrackerDocument,
  TrackerRef,
} from "../trackers/types";
import { addEvidence, type MergedPr, type PrEvidence } from "./github-port";

/**
 * What the factory needs from a project's issue tracker (§9): issues, labels, comments and the
 * people behind them, as a port so tests can run the loop against a scripted tracker.
 * `TrackerFactoryIssues` implements it over the project's tracker.
 */
export interface FactoryIssues {
  /**
   * The login CodeDen writes as in the project's tracker (always trusted); null when unknown or
   * when the project has no tracker.
   */
  viewerLogin(projectId: string): Promise<string | null>;
  /** An issue's author and their association with the repository (one API call). */
  issueAuthor(projectId: string, number: number): Promise<IssueAuthor>;
  /**
   * Everyone who commented on an issue or pull request, one entry per comment: its conversation
   * and, with `pr`, the pull request's reviews and review comments.
   */
  commenters(projectId: string, number: number, opts: { pr: boolean }): Promise<Commenter[]>;
  /**
   * File an issue. `epic` is the key of the epic the work came from (FR-F9): where the tracker
   * nests issues, the issue is its child (or `relates` to it past the nesting depth), in the
   * current or next phase. Ignored where issues don't nest (GitHub Issues, NFR-3).
   */
  createIssue(
    projectId: string,
    req: { title: string; body: string; labels: string[]; epic?: string },
  ): Promise<GitHubIssueRef>;
  labelIssue(projectId: string, number: number, labels: string[]): Promise<void>;
  /** Remove labels from an issue (one it doesn't have is no error); the projection follows. */
  unlabelIssue(projectId: string, number: number, labels: string[]): Promise<void>;
  comment(projectId: string, number: number, body: string): Promise<void>;
  /** Open issues (projection), for intake. */
  openIssues(projectId: string): GithubIssue[];
  /** One issue from the projection (open or closed); null when it was never synced. */
  issue(projectId: string, number: number): GithubIssue | null;
  /**
   * Whether a merged PR closes the issue: the code host's own links when the project has no
   * tracker or one linked by it natively (`nativePrLinking`), else the tracker's closing keywords
   * in the PR's text.
   */
  closes(projectId: string, issue: { number: number; key: string }, pr: MergedPr): boolean;
  /**
   * Whether the project's issues live on the code host (no tracker, or one whose issues are the
   * code host's own: `issuesOnCodeHost`), so an issue's number is also a GitHub issue number there.
   */
  issueOnCodeHost(projectId: string): boolean;
  /**
   * Whether the project's tracker nests issues (`capabilities.hierarchy`), so a leaf too big to
   * build can be split into children (FR-F5). Absent or false on GitHub Issues (NFR-3).
   */
  nestsIssues?(projectId: string): boolean;
  /**
   * Whether the project's tracker groups issues into initiatives (`capabilities.initiatives`), so
   * the factory reports per initiative (FR-L13). Absent or false on GitHub Issues (NFR-3).
   */
  hasInitiatives?(projectId: string): boolean;
  /** CodeDen's own `attach_evidence` comments on an issue in the project's tracker. */
  issueEvidence(projectId: string, number: number): Promise<PrEvidence>;
  /**
   * The documents linked to an issue and its ancestors, for a builder's brief (FR-L10); empty when
   * the tracker has no documents (`capabilities.documents`). Read when a brief is built only.
   */
  linkedDocuments?(projectId: string, number: number): Promise<LinkedDocument[]>;
  /**
   * Post a document linked to the issue (a leaf's spec); null when the tracker has no documents,
   * and the caller comments instead.
   */
  attachDocument?(
    projectId: string,
    number: number,
    doc: { title: string; content: string; spec?: boolean },
  ): Promise<TrackerDocument | null>;
}

export interface TrackerFactoryIssuesDeps {
  trackers: TrackerRegistry;
  projects: { get(id: string): Project };
  /** Pull requests live on GitHub (the code host), and its store holds every tracker's issues. */
  github: GithubService;
  /** Where a refused `relates` link to the epic is reported (the filing still succeeds). */
  log?: (message: string) => void;
}

/**
 * `FactoryIssues` over the project's tracker from the registry. Pull request commenters stay on
 * GitHub, the code host. A project without a tracker has no issue work: labels and comments are
 * skipped, and creating an issue or reading its author fails with `409 no_issue_tracker`.
 */
export class TrackerFactoryIssues implements FactoryIssues {
  constructor(private readonly deps: TrackerFactoryIssuesDeps) {}

  async viewerLogin(projectId: string): Promise<string | null> {
    const t = this.tracker(projectId);
    return t ? t.tracker.viewerLogin(t.project) : null;
  }

  async issueAuthor(projectId: string, number: number): Promise<IssueAuthor> {
    const { project, tracker } = this.required(projectId);
    return tracker.issueAuthor(project, this.ref(projectId, number));
  }

  async commenters(projectId: string, number: number, opts: { pr: boolean }): Promise<Commenter[]> {
    const { github } = this.deps;
    if (opts.pr)
      return people.commenters(github.client, github.githubRepo(projectId), number, true);
    const t = this.tracker(projectId);
    return t ? t.tracker.commenters(t.project, this.ref(projectId, number)) : [];
  }

  async createIssue(
    projectId: string,
    { epic, ...req }: { title: string; body: string; labels: string[]; epic?: string },
  ) {
    const { project, tracker } = this.required(projectId);
    const under = epic ? this.under(projectId, tracker, epic) : {};
    const issue = await tracker.createIssue(project, { ...req, ...under.place });
    const { number, url, title, key } = issue;
    if (under.relates && tracker.link) {
      // The issue is filed; a link the tracker refuses leaves it loose, as before FR-F9, rather
      // than failing the filing (which would file it again).
      await tracker
        .link(project, { number, key }, { relates: [under.relates] })
        .catch((error: unknown) => {
          this.deps.log?.(
            `factory: ${key}: filed outside epic ${epic}; linking it as "relates" failed: ${errorMessage(error)}`,
          );
        });
    }
    return { number, url, title, key, tracker: issue.tracker };
  }

  /**
   * Where an issue from `epic`'s work goes (FR-F9): its child while the nesting depth allows,
   * else `relates` to it; in the current phase, or the next when the current one ended.
   */
  private under(
    projectId: string,
    tracker: IssueTracker,
    epic: string,
  ): { place?: { parent?: string; phase?: string }; relates?: TrackerRef } {
    const caps = tracker.capabilities;
    if (caps.hierarchy <= 0) return {};
    const data = this.deps.github.data;
    const byKey = (key: string) => {
      const found = data.issue(projectId, Number(/-(\d+)$/.exec(key)?.[1]));
      return found?.key === key ? found : undefined;
    };
    let ancestors = 0;
    for (let at = byKey(epic)?.parentKey; at && ancestors <= caps.hierarchy; ancestors++) {
      at = byKey(at)?.parentKey;
    }
    const phase = caps.phases ? filingPhase(data.phases(projectId), new Date()) : null;
    const place = phase ? { phase: phase.id } : {};
    if (ancestors < caps.hierarchy) return { place: { ...place, parent: epic } };
    const number = byKey(epic)?.number;
    return caps.relations && number ? { place, relates: { number, key: epic } } : { place };
  }

  async labelIssue(projectId: string, number: number, labels: string[]): Promise<void> {
    await this.setLabels(projectId, number, { add: labels, remove: [] });
  }

  async unlabelIssue(projectId: string, number: number, labels: string[]): Promise<void> {
    await this.setLabels(projectId, number, { add: [], remove: labels });
  }

  async comment(projectId: string, number: number, body: string): Promise<void> {
    const t = this.tracker(projectId);
    if (t) await t.tracker.comment(t.project, this.ref(projectId, number), body);
  }

  nestsIssues(projectId: string): boolean {
    return (this.tracker(projectId)?.tracker.capabilities.hierarchy ?? 0) > 0;
  }

  hasInitiatives(projectId: string): boolean {
    return this.tracker(projectId)?.tracker.capabilities.initiatives === true;
  }

  openIssues(projectId: string): GithubIssue[] {
    return this.deps.github.data.issues(projectId, "open", 200);
  }

  issue(projectId: string, number: number): GithubIssue | null {
    return this.deps.github.data.issue(projectId, number) ?? null;
  }

  closes(projectId: string, issue: { number: number; key: string }, pr: MergedPr): boolean {
    const t = this.tracker(projectId);
    // No tracker: the code host's own links, as before trackers (a GitHub project without one).
    if (!t || t.tracker.capabilities.nativePrLinking) return pr.linkedIssues.includes(issue.number);
    const key = issue.key.toUpperCase();
    return t.tracker.parseClosingRefs(pr.text).some((k) => k.toUpperCase() === key);
  }

  issueOnCodeHost(projectId: string): boolean {
    const t = this.tracker(projectId);
    return !t || t.tracker.capabilities.issuesOnCodeHost === true;
  }

  async issueEvidence(projectId: string, number: number): Promise<PrEvidence> {
    const found: PrEvidence = { screenshots: false, testOutput: false };
    const t = this.tracker(projectId);
    if (!t) return found;
    const ref = this.ref(projectId, number);
    const [comments, viewer] = await Promise.all([
      t.tracker.newComments(t.project, ref, 0),
      t.tracker.viewerLogin(t.project),
    ]);
    addEvidence(found, comments, viewer);
    return found;
  }

  async linkedDocuments(projectId: string, number: number): Promise<LinkedDocument[]> {
    const t = this.documents(projectId);
    return t?.tracker.linkedDocuments
      ? t.tracker.linkedDocuments(t.project, this.ref(projectId, number))
      : [];
  }

  async attachDocument(
    projectId: string,
    number: number,
    doc: { title: string; content: string; spec?: boolean },
  ): Promise<TrackerDocument | null> {
    const t = this.documents(projectId);
    return t?.tracker.attachDocument
      ? t.tracker.attachDocument(t.project, this.ref(projectId, number), doc)
      : null;
  }

  /** The project's tracker when it has documents (FR-L10); null for GitHub (NFR-3). */
  private documents(projectId: string): { project: Project; tracker: IssueTracker } | null {
    const t = this.tracker(projectId);
    return t?.tracker.capabilities.documents ? t : null;
  }

  private async setLabels(
    projectId: string,
    number: number,
    change: { add: string[]; remove: string[] },
  ): Promise<void> {
    const t = this.tracker(projectId);
    if (!t?.tracker.capabilities.labels) return;
    // A project set to skip missing labels (FR-F1) gets none created: the factory keeps the type
    // in its own item state.
    const missing = t.tracker.capabilities.createLabels
      ? trackerOptions(t.project.tracker).missingLabels
      : "skip";
    await t.tracker.setLabels(t.project, this.ref(projectId, number), change, { missing });
  }

  private tracker(projectId: string): { project: Project; tracker: IssueTracker } | null {
    const project = this.deps.projects.get(projectId);
    const tracker = this.deps.trackers.forProject(project);
    return tracker ? { project, tracker } : null;
  }

  private required(projectId: string): { project: Project; tracker: IssueTracker } {
    const t = this.tracker(projectId);
    if (!t) throw conflict("This project has no issue tracker", "no_issue_tracker");
    return t;
  }

  private ref(projectId: string, number: number) {
    return issueRef(this.deps.github.data, projectId, number);
  }
}
