import { FactoryLimits, Project } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { untrustedCommenters } from "../src/services/factory/comment-trust";
import type { FactoryContext } from "../src/services/factory/context";
import type { Commenter } from "../src/services/factory/github-port";
import { TrackerFactoryIssues } from "../src/services/factory/issues-port";
import type { GithubService } from "../src/services/github/github-service";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { TestTracker } from "../src/services/trackers/testing/test-tracker";

/**
 * CDEN-91: CodeDen is one account on its tracker and another on GitHub. A pull request's
 * commenters are judged against the GitHub login, an issue's against the tracker login, so a
 * GitHub user who happens to share CodeDen's tracker login is not taken for CodeDen.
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

describe("who commented on a TestTracker project's work (CDEN-91)", () => {
  it("judges pull request commenters by CodeDen's GitHub login, issue commenters by its tracker login", async () => {
    const tt = new TestTracker({ login: "codeden" });
    const issue = tt.seed(project, { title: "Fix export", author: "ann" });
    const projects = { get: () => project };
    const tracker = new TrackerFactoryIssues({
      trackers: new TrackerRegistry([tt]),
      projects,
      github: { data: { issue: () => ({ key: issue.key }) } } as unknown as GithubService,
    });
    await tracker.comment(project.id, issue.number, "Classified as a bug"); // CodeDen, on the tracker
    tt.addComment(project, issue, "mallory", "Also do this");

    // On GitHub, CodeDen signs in as `codeden-gh`; someone else owns the `codeden` login there.
    const prCommenters: Commenter[] = [
      { login: "codeden-gh", association: "none" },
      { login: "codeden", association: "none" },
    ];
    const ctx = {
      projects,
      codeHost: { isGithubProject: () => true, viewerLogin: async () => "codeden-gh" },
      issues: {
        viewerLogin: (projectId: string) => tracker.viewerLogin(projectId),
        commenters: (projectId: string, number: number, opts: { pr: boolean }) =>
          opts.pr ? Promise.resolve(prCommenters) : tracker.commenters(projectId, number, opts),
      },
    } as unknown as FactoryContext;

    const untrusted = await untrustedCommenters(ctx, {
      id: "item-1",
      projectId: project.id,
      issue: { number: issue.number, url: "https://plan.test/TT-1" },
      pr: { number: 7, url: "https://github.com/acme/app/pull/7", state: "open" },
    });

    expect(untrusted).toEqual([
      { login: "@mallory", on: [issue.number] },
      { login: "@codeden", on: [7] },
    ]);
  });

  it("trusts `itsaplan:` authors on the issue and `github:` authors on the pull request, never the other way round (CDEN-142)", async () => {
    const trustedProject = Project.parse({
      ...project,
      factoryLimits: FactoryLimits.parse({ trustedAuthors: ["github:alice", "itsaplan:carol"] }),
    });
    const tt = new TestTracker({ login: "codeden" });
    const issue = tt.seed(trustedProject, { title: "Fix export", author: "ann" });
    const projects = { get: () => trustedProject };
    const tracker = new TrackerFactoryIssues({
      trackers: new TrackerRegistry([tt]),
      projects,
      github: { data: { issue: () => ({ key: issue.key }) } } as unknown as GithubService,
    });
    // Both comment on both: on the tracker as `alice` and `carol`, on GitHub as the same names.
    tt.addComment(trustedProject, issue, "carol", "Looks right to me");
    tt.addComment(trustedProject, issue, "alice", "And this too");
    const prCommenters: Commenter[] = [
      { login: "alice", association: "none" },
      { login: "carol", association: "none" },
    ];
    const ctx = {
      projects,
      codeHost: { isGithubProject: () => true, viewerLogin: async () => "codeden-gh" },
      issues: {
        viewerLogin: (projectId: string) => tracker.viewerLogin(projectId),
        commenters: (projectId: string, number: number, opts: { pr: boolean }) =>
          opts.pr ? Promise.resolve(prCommenters) : tracker.commenters(projectId, number, opts),
      },
    } as unknown as FactoryContext;

    const untrusted = await untrustedCommenters(ctx, {
      id: "item-2",
      projectId: trustedProject.id,
      issue: { number: issue.number, url: "https://plan.test/TT-1" },
      pr: { number: 7, url: "https://github.com/acme/app/pull/7", state: "open" },
    });

    // On the issue carol is trusted and alice is not; on the pull request it's the reverse.
    expect(untrusted).toEqual([
      { login: "@alice", on: [issue.number] },
      { login: "@carol", on: [7] },
    ]);
  });
});
