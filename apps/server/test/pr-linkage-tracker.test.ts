import { FactoryLimits, type GithubPr, Project, type Session } from "@codeden/contracts";
import { afterEach, describe, expect, it } from "vitest";
import { PrFollowUp } from "../src/services/github/follow-up";
import { closingLines, type GqlPullRequest, toGithubPr } from "../src/services/github/graphql";
import { parseClosingRefs } from "../src/services/trackers/itsaplan/write";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { TestTracker } from "../src/services/trackers/testing/test-tracker";
import type { TrackerRef } from "../src/services/trackers/types";
import { sampleSession } from "./helpers";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * CDEN-35: PR linkage through the project's tracker. A merged PR completes and comments on the
 * issues its closing references name, read by the tracker (Fixes/Closes/Resolves, never Refs or
 * Part of); GitHub Issues keeps GitHub's own links. A GitHub project on another tracker polls its
 * PRs without asking GitHub for issues (FR-S5).
 */

const ts = "2026-12-01T10:00:00.000Z";
const project = Project.parse({
  id: "p-tt",
  kind: "github",
  github: {
    owner: "acme",
    repo: "app",
    remoteUrl: "https://github.com/acme/app.git",
    defaultBranch: "main",
  },
  tracker: {
    kind: "itsaplan",
    baseUrl: "https://plan.test",
    projectKey: "TT",
    identity: { itsaplanUserId: "u1", username: "codeden", actsAs: "pm" },
    missingLabels: "create",
  },
  name: "App",
  slug: "app",
  path: "/tmp/app",
  isGitRepo: true,
  defaultBranch: "main",
  defaultProvider: "fake",
  autonomy: null,
  autonomyMode: "assisted",
  factoryLimits: FactoryLimits.parse({}),
  timezone: null,
  createdAt: ts,
  updatedAt: ts,
  archivedAt: null,
});

const mergedPr: GithubPr = {
  id: `${project.id}:40`,
  projectId: project.id,
  number: 40,
  title: "feat: export to CSV",
  state: "merged",
  url: "https://github.com/acme/app/pull/40",
  author: "codeden",
  headBranch: "codeden/export",
  baseBranch: "main",
  headSha: "abc",
  checks: { state: "success", total: 0, passed: 0, failed: 0, pending: 0, checks: [] },
  reviewDecision: "none",
  reviews: [],
  mergeable: "unknown",
  linkedIssues: [],
  requestedReviewers: [],
  commits: [{ sha: "abc", message: "Add the export" }],
  closingLines: [],
  sessionId: "s1",
  createdAt: ts,
  updatedAt: ts,
  mergedAt: ts,
  closedAt: ts,
};

/** A tracker without native PR linking that reads closing refs as itsaplan does. */
function itsaplanLike(nativePrLinking = false, refuseOpenChecklist = false): TestTracker {
  const tracker = new TestTracker({ capabilities: { nativePrLinking }, refuseOpenChecklist });
  tracker.parseClosingRefs = (text) => parseClosingRefs(text);
  return tracker;
}

interface FollowUpEnv {
  tracker: TestTracker;
  followUp: PrFollowUp;
  refs: TrackerRef[];
  statusCalls: string[];
  logs: string[];
  comments: (ref: TrackerRef) => Promise<string[]>;
}

/** A follow-up over a scripted session and tracker, with TT-1..TT-4 in the projection. */
function followUpEnv(tracker = itsaplanLike(), session: Partial<Session> = {}): FollowUpEnv {
  const refs = [1, 2, 3, 4].map((n) => tracker.seed(project, { title: `Issue ${n}` }));
  const keys = new Map(refs.map((r) => [r.number, r.key]));
  const statusCalls: string[] = [];
  const setStatus = tracker.setStatus.bind(tracker);
  tracker.setStatus = async (p, ref, status, opts) => {
    statusCalls.push(`${ref.key} ${status}`);
    return setStatus(p, ref, status, opts);
  };
  // Running, so the merge closes no process: only the link back is under test.
  const current: Session = { ...sampleSession, id: "s1", status: "running", ...session };
  const logs: string[] = [];
  const inbox = new Map<string, unknown>();
  const followUp = new PrFollowUp({
    repo: {
      find: () => ({ session: current }),
      update: (_id: string, fn: (s: Session) => Session) => fn(current),
    },
    inbox: {
      dismissRequestsForSession: () => undefined,
      find: (id: string) => inbox.get(id),
      put: (item: { id: string }) => inbox.set(item.id, item),
    },
    issuesOf: () => ({ project, tracker }),
    store: {
      issue: (_p: string, n: number) => (keys.has(n) ? { key: keys.get(n) ?? "" } : undefined),
    },
    log: (message: string) => logs.push(message),
  } as never);
  const comments = async (ref: TrackerRef) =>
    (await tracker.getIssue(project, ref)).recentComments.map((c) => c.body);
  return { tracker, followUp, refs, statusCalls, logs, comments };
}

describe("merged PR follow-up through the tracker (CDEN-35)", () => {
  it("completes and comments on the issues its closing refs name, never Refs or Part of", async () => {
    const env = followUpEnv();
    const [tt1, tt2, tt3, tt4] = env.refs as [TrackerRef, TrackerRef, TrackerRef, TrackerRef];
    const pr: GithubPr = {
      ...mergedPr,
      title: "feat: export (closes TT-4)",
      commits: [{ sha: "abc", message: "Fixes TT-1" }],
      closingLines: closingLines("Resolves TT-2\nRefs TT-3\nPart of TT-3\nFixes OTHER-9"),
    };
    await env.followUp.handle("pr.merged", pr);

    expect(env.statusCalls.sort()).toEqual(["TT-1 completed", "TT-2 completed", "TT-4 completed"]);
    for (const ref of [tt1, tt2, tt4]) {
      expect((await env.tracker.getIssue(project, ref)).state).toBe("closed");
      const said = await env.comments(ref);
      expect(said).toHaveLength(1);
      expect(said[0]).toContain(`Resolved by [#40](${pr.url})`);
    }
    expect((await env.tracker.getIssue(project, tt3)).state).toBe("open");
    expect(await env.comments(tt3)).toEqual([]);
  });

  it("never completes this project's issue for another project's key with its number", async () => {
    const env = followUpEnv();
    const tt2 = env.refs[1] as TrackerRef;
    const pr = { ...mergedPr, closingLines: closingLines("Fixes OTHER-2") };
    await env.followUp.handle("pr.merged", pr);
    expect(env.statusCalls).toEqual([]);
    expect((await env.tracker.getIssue(project, tt2)).state).toBe("open");
    expect(await env.comments(tt2)).toEqual([]);
  });

  it("reads an issue of this project the projection lacks yet from the tracker (CDEN-114)", async () => {
    const env = followUpEnv();
    // Opened in the tracker after the last sync: TT-5 is not in the projection.
    const tt5 = env.tracker.seed(project, { title: "Issue 5" });
    const pr = { ...mergedPr, closingLines: closingLines("Fixes TT-5\nFixes OTHER-5") };
    await env.followUp.handle("pr.merged", pr);
    expect(env.statusCalls).toEqual(["TT-5 completed"]);
    expect((await env.tracker.getIssue(project, tt5)).state).toBe("closed");
    const said = await env.comments(tt5);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain(`Resolved by [#40](${pr.url})`);
    expect(env.logs).toEqual(["github follow-up for PR #40: OTHER-5 is not an issue here"]);
  });

  it("logs, and doesn't throw, when the tracker can't read an unsynced key", async () => {
    const env = followUpEnv();
    const pr = { ...mergedPr, closingLines: closingLines("Fixes TT-9\nFixes TT-1") };
    await expect(env.followUp.handle("pr.merged", pr)).resolves.toBeUndefined();
    expect(env.statusCalls).toEqual(["TT-1 completed"]);
    expect(env.logs).toHaveLength(1);
    expect(env.logs[0]).toMatch(/^github follow-up for PR #40: TT-9: .*no issue TT-9/);
  });

  it("never acts on GitHub's own Fixes #N links for another tracker (FR-S5)", async () => {
    const env = followUpEnv();
    const pr = { ...mergedPr, linkedIssues: [1, 2], closingLines: ["Fixes #1", "Closes #2"] };
    await env.followUp.handle("pr.merged", pr);
    expect(env.statusCalls).toEqual([]);
    for (const ref of env.refs) expect(await env.comments(ref)).toEqual([]);
  });

  it("completes once and comments once when the tracker already linked the PR itself", async () => {
    const env = followUpEnv();
    const tt1 = env.refs[0] as TrackerRef;
    // itsaplan's own git integration saw the merge first and completed the issue.
    await env.tracker.setStatus(project, tt1, "completed");
    env.statusCalls.length = 0;
    const pr = { ...mergedPr, closingLines: ["Fixes TT-1"] };

    await env.followUp.handle("pr.merged", pr);
    await env.followUp.handle("pr.merged", pr);
    expect(env.statusCalls).toEqual([]);
    expect(await env.comments(tt1)).toHaveLength(1);
  });

  it("keeps GitHub Issues on GitHub's links: comments only, no status change", async () => {
    const env = followUpEnv(itsaplanLike(true), {
      issue: { number: 2, url: "https://github.com/acme/app/issues/2" },
    });
    const pr = { ...mergedPr, linkedIssues: [1], closingLines: ["Fixes TT-3"] };
    await env.followUp.handle("pr.merged", pr);
    expect(env.statusCalls).toEqual([]);
    const [tt1, tt2, tt3] = env.refs as [TrackerRef, TrackerRef, TrackerRef];
    expect(await env.comments(tt1)).toEqual([expect.stringContaining("Resolved by #40")]);
    expect(await env.comments(tt2)).toEqual([expect.stringContaining("Resolved by #40")]);
    expect(await env.comments(tt3)).toEqual([]);
  });

  it("says Resolved by once the checklist closes, after a checklist-still-open comment (CDEN-141)", async () => {
    const env = followUpEnv(itsaplanLike(false, true));
    const ref = env.tracker.seed(project, {
      title: "Export",
      stateType: "started",
      checklist: ["works"],
    });
    const pr = { ...mergedPr, closingLines: [`Fixes ${ref.key}`] };
    const resolved = `Resolved by [#40](${pr.url})`;

    await env.followUp.handle("pr.merged", pr);
    expect((await env.tracker.getIssue(project, ref)).state).not.toBe("closed");
    let said = await env.comments(ref);
    expect(said).toEqual([expect.stringContaining("still has open checklist items")]);
    expect(said[0]).toContain(pr.url);

    await env.tracker.setChecklistItem(project, ref, "1", true);
    await env.followUp.handle("pr.merged", pr);
    expect((await env.tracker.getIssue(project, ref)).state).toBe("closed");
    said = await env.comments(ref);
    expect(said.filter((c) => c.includes(resolved))).toHaveLength(1);

    await env.followUp.handle("pr.merged", pr);
    expect((await env.comments(ref)).filter((c) => c.includes(resolved))).toHaveLength(1);
  });

  it("stays silent when another comment already names the PR's URL (CDEN-141)", async () => {
    const env = followUpEnv();
    const tt1 = env.refs[0] as TrackerRef;
    const pr = { ...mergedPr, closingLines: ["Fixes TT-1"] };
    // The factory's merge comment (CDEN-295) names the PR without saying "Resolved by".
    await env.tracker.comment(project, tt1, `Merged [#40](${pr.url}) into main.`);

    await env.followUp.handle("pr.merged", pr);
    expect((await env.tracker.getIssue(project, tt1)).state).toBe("closed");
    expect(await env.comments(tt1)).toEqual([`Merged [#40](${pr.url}) into main.`]);
  });
});

describe("merged PR follow-up by the tracker's <team>.<key> ref (CDEN-120)", () => {
  /**
   * The project with this `projectRef`, an itsaplan-like tracker whose keys are `WEB-n` with
   * WEB-1 in the projection, and a follow-up over them. WEB differs from the project key (TT)
   * and from the team, so only the ref's key part, cut at its last dot, names these issues.
   */
  function refEnv(projectRef: string) {
    const tracker = project.tracker as Extract<Project["tracker"], { kind: "itsaplan" }>;
    const onRef: Project = { ...project, tracker: { ...tracker, projectRef } };
    const issues = new TestTracker({ capabilities: { nativePrLinking: false }, prefix: "WEB" });
    issues.parseClosingRefs = (text) => parseClosingRefs(text);
    const synced = issues.seed(onRef, { title: "Issue 1" });
    const statusCalls: string[] = [];
    const setStatus = issues.setStatus.bind(issues);
    issues.setStatus = async (p, ref, status, opts) => {
      statusCalls.push(`${ref.key} ${status}`);
      return setStatus(p, ref, status, opts);
    };
    const current: Session = { ...sampleSession, id: "s1", status: "running" };
    const logs: string[] = [];
    const followUp = new PrFollowUp({
      repo: {
        find: () => ({ session: current }),
        update: (_id: string, fn: (s: Session) => Session) => fn(current),
      },
      inbox: { dismissRequestsForSession: () => undefined },
      issuesOf: () => ({ project: onRef, tracker: issues }),
      store: {
        issue: (_p: string, n: number) => (n === synced.number ? { key: synced.key } : undefined),
      },
      log: (message: string) => logs.push(message),
    } as never);
    return { onRef, issues, followUp, statusCalls, logs };
  }

  // A team without a dot, and one with a dot (where a cut at the first dot would give "eu.WEB").
  for (const projectRef of ["acme.WEB", "acme.eu.WEB"]) {
    it(`completes an unsynced key named by the ref's key part (${projectRef})`, async () => {
      const env = refEnv(projectRef);
      // Opened in the tracker after the last sync: WEB-2 is not in the projection.
      const web2 = env.issues.seed(env.onRef, { title: "Issue 2" });
      const pr = { ...mergedPr, closingLines: closingLines("Fixes WEB-2\nFixes ACME-2") };
      await env.followUp.handle("pr.merged", pr);
      expect(env.statusCalls).toEqual(["WEB-2 completed"]);
      const issue = await env.issues.getIssue(env.onRef, web2);
      expect(issue.state).toBe("closed");
      expect(issue.recentComments.map((c) => c.body)).toEqual([
        expect.stringContaining(`Resolved by [#40](${pr.url})`),
      ]);
      expect(env.logs).toEqual(["github follow-up for PR #40: ACME-2 is not an issue here"]);
    });
  }
});

describe("closing lines kept from a PR body (CDEN-35, CDEN-106 follow-ups)", () => {
  it("keeps a keyword and key split by a line break or a non-breaking space", () => {
    const lines = closingLines("Done.\nFixes\nTT-1\nCloses TT-2\nResolves:\r\nTT-3");
    expect(lines).toEqual(["Fixes TT-1", "Closes TT-2", "Resolves: TT-3"]);
    expect(lines.flatMap((l) => parseClosingRefs(l))).toEqual(["TT-1", "TT-2", "TT-3"]);
  });

  it("caps how many lines it keeps and how long each one is", () => {
    const many = Array.from({ length: 50 }, (_, i) => `Fixes TT-${i + 1}`).join("\n");
    expect(closingLines(many)).toHaveLength(20);
    const long = `${"x".repeat(400)} fixes TT-7 ${"y".repeat(400)}`;
    const [kept] = closingLines(long);
    expect(kept).toHaveLength(200);
    expect(parseClosingRefs(kept ?? "")).toEqual(["TT-7"]);
  });

  it("never lets prose 'fixed' lines push a real closing reference out of the cap (CDEN-115)", () => {
    const prose = Array.from({ length: 25 }, (_, i) => `- fixed flaky test ${i + 1}`);
    const kept = closingLines([...prose, "", "Fixes CDEN-12"].join("\n"));
    expect(kept).toHaveLength(20);
    expect(kept.at(-1)).toBe("Fixes CDEN-12");
    expect(kept.slice(0, 19)).toEqual(prose.slice(0, 19));
    expect(parseClosingRefs(kept.join("\n"))).toEqual(["CDEN-12"]);
  });

  it("copies the body's closing lines into the projected PR", () => {
    const node = {
      number: 40,
      title: "feat: export",
      state: "MERGED",
      merged: true,
      isDraft: false,
      url: mergedPr.url,
      author: { login: "codeden" },
      headRefName: "codeden/export",
      baseRefName: "main",
      headRefOid: "abc",
      head: { nodes: [] },
      reviewDecision: null,
      reviews: { nodes: [] },
      mergeable: "UNKNOWN",
      closingIssuesReferences: { nodes: [{ number: 7 }] },
      reviewRequests: { nodes: [] },
      commits: { nodes: [{ commit: { oid: "abc", messageHeadline: "Add it" } }] },
      body: "Adds the export.\n\nFixes TT-1\nRefs TT-2\nCloses #7",
      createdAt: ts,
      updatedAt: ts,
      mergedAt: ts,
      closedAt: ts,
    } as unknown as GqlPullRequest;
    const pr = toGithubPr(project.id, node, null);
    expect(pr.closingLines).toEqual(["Fixes TT-1", "Closes #7"]);
    expect(pr.linkedIssues).toEqual([7]);
  });
});

describe("PR polling for a GitHub project on another tracker (FR-S5)", () => {
  let env: GithubEnv | null = null;
  afterEach(async () => {
    await env?.close();
    env = null;
  });

  const issueRequests = (e: GithubEnv) => e.gh.requests.filter((r) => r.path.includes("/issues"));

  it("lists PRs without any GitHub issue request, and still sees their changes", async () => {
    env = createGithubEnv({
      tracker: project.tracker,
      trackers: new TrackerRegistry([itsaplanLike()]),
    });
    env.gh.addIssue({ title: "A GitHub issue nobody reads" });
    env.gh.addPr("codeden/task-1", { body: "Fixes TT-1" });
    env.addSession({ branch: "codeden/task-1" });

    await env.service.syncNow("p-gh");
    expect(env.service.listPrs("p-gh").map((p) => p.number)).toEqual([2]);
    expect(env.service.listPrs("p-gh")[0]?.closingLines).toEqual(["Fixes TT-1"]);

    // The first incremental poll keeps the listing's ETag; an idle poll then costs a 304.
    await env.service.syncNow("p-gh");
    await env.service.syncNow("p-gh");
    const pulls = env.gh.requests.filter((r) => r.method === "GET" && r.path.endsWith("/pulls"));
    expect(pulls.at(-1)?.status).toBe(304);

    env.gh.addPr("codeden/task-2", { title: "Another" });
    await env.service.syncNow("p-gh");
    expect(env.service.listPrs("p-gh").map((p) => p.number)).toContain(3);
    expect(issueRequests(env)).toEqual([]);
  });

  it("opens the PR with the tracker's closing line for the session's issue", async () => {
    const tracker = itsaplanLike();
    env = createGithubEnv({ tracker: project.tracker, trackers: new TrackerRegistry([tracker]) });
    tracker.seed({ id: "p-gh" }, { title: "Export" });
    const { issues } = await tracker.sync({ id: "p-gh" } as Project, null);
    env.store.append([
      { type: "github.synced", sessionId: null, payload: { projectId: "p-gh", issues, prs: [] } },
    ]);
    const session = env.addSession({
      issue: { number: 1, url: "https://plan.test/TT-1", key: "TT-1", tracker: "itsaplan" },
    });
    await env.service.createPullRequest(session.id, { title: "feat: export", body: "Adds it." });
    const created = env.gh.requests.find((r) => r.method === "POST" && r.path.endsWith("/pulls"));
    const body = (created?.body as { body: string } | undefined)?.body ?? "";
    expect(body).toContain("Fixes TT-1");
    expect(body).not.toContain("#1");
    expect(body).not.toContain("Part of");
  });

  it("links a leaf's PR to its epic with a non-closing 'Part of' line", async () => {
    const tracker = itsaplanLike();
    env = createGithubEnv({ tracker: project.tracker, trackers: new TrackerRegistry([tracker]) });
    const epic = tracker.seed({ id: "p-gh" }, { title: "Exports" });
    const p = { id: "p-gh" } as Project;
    await tracker.createIssue(p, { title: "CSV", body: "", labels: [], parent: epic.key });
    const { issues } = await tracker.sync(p, null);
    env.store.append([
      { type: "github.synced", sessionId: null, payload: { projectId: "p-gh", issues, prs: [] } },
    ]);
    const session = env.addSession({
      issue: { number: 2, url: "https://plan.test/TT-2", key: "TT-2", tracker: "itsaplan" },
    });
    await env.service.createPullRequest(session.id, { title: "feat: csv", body: "Adds it." });
    const created = env.gh.requests.find((r) => r.method === "POST" && r.path.endsWith("/pulls"));
    const body = (created?.body as { body: string } | undefined)?.body ?? "";
    expect(body).toContain("Fixes TT-2");
    expect(body).toContain("Part of TT-1");
    // Only the leaf closes; the epic is never a closing ref.
    expect(parseClosingRefs(body)).toEqual(["TT-2"]);
  });

  it("attaches evidence on the tracker's issue, not GitHub's same number", async () => {
    const tracker = itsaplanLike();
    env = createGithubEnv({ tracker: project.tracker, trackers: new TrackerRegistry([tracker]) });
    const ref = tracker.seed({ id: "p-gh" }, { title: "Export" });
    const { issues } = await tracker.sync({ id: "p-gh" } as Project, null);
    env.store.append([
      { type: "github.synced", sessionId: null, payload: { projectId: "p-gh", issues, prs: [] } },
    ]);
    const session = env.addSession({
      issue: { number: 1, url: "https://plan.test/TT-1", key: "TT-1", tracker: "itsaplan" },
    });
    const result = await env.service.attachEvidence(session.id, { summary: "All 12 tests pass" });
    expect(result.target).toEqual({ kind: "issue", number: 1 });
    const said = (await tracker.getIssue({ id: "p-gh" } as Project, ref)).recentComments;
    expect(said.map((c) => c.body)).toEqual([expect.stringContaining("All 12 tests pass")]);
    expect(env.gh.requests.filter((r) => r.path.includes("/issues"))).toEqual([]);
  });

  it("keeps the issues listing for a project on GitHub Issues (parity)", async () => {
    env = createGithubEnv();
    env.gh.addPr("codeden/task-1");
    await env.service.syncNow("p-gh");
    expect(issueRequests(env).length).toBeGreaterThan(0);
    expect(env.gh.requests.some((r) => r.method === "GET" && r.path.endsWith("/pulls"))).toBe(
      false,
    );
  });
});
