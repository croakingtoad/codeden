import { FactoryLimits, Project } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import type { FactoryContext } from "../src/services/factory/context";
import { addEvidence, GithubFactoryCodeHost } from "../src/services/factory/github-port";
import { TrackerFactoryIssues } from "../src/services/factory/issues-port";
import { findEvidence } from "../src/services/factory/verify";
import { EVIDENCE_HEADING } from "../src/services/github/evidence";
import type { GithubService } from "../src/services/github/github-service";
import { GITHUB_CAPABILITIES } from "../src/services/trackers/github/tracker";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { TestTracker } from "../src/services/trackers/testing/test-tracker";

/**
 * CDEN-90: the evidence check reads the issue where it lives. On a tracker that isn't the code
 * host, the issue's number is the tracker's, so GitHub is asked about the PR only and the issue's
 * evidence comes from the tracker; a GitHub project reads both from GitHub, as before.
 */

const ts = "2026-12-01T10:00:00.000Z";
const SCREENSHOT = `${EVIDENCE_HEADING}\n\n![shot](https://github.com/acme/app/blob/x/a.png?raw=true)`;
const TESTS = `${EVIDENCE_HEADING}\n\n<details><summary>Test output</summary>ok</details>`;

function projectWith(tracker: unknown): Project {
  return Project.parse({
    id: "p-ev",
    kind: "github",
    github: {
      owner: "acme",
      repo: "app",
      remoteUrl: "https://github.com/acme/app.git",
      defaultBranch: "main",
    },
    tracker,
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
}

const ITSAPLAN = {
  kind: "itsaplan",
  baseUrl: "https://plan.test",
  projectKey: "TT",
  identity: { itsaplanUserId: "u1", username: "codeden", actsAs: "pm" },
  missingLabels: "create",
};

/** GitHub with these comments per issue/PR number, recording which numbers were read. */
function fakeGithub(comments: Record<number, { login: string; body: string }[]>) {
  const read: number[] = [];
  const github = {
    githubRepo: () => ({ owner: "acme", repo: "app" }),
    viewerLogin: async () => "codeden-gh",
    data: { issue: (_p: string, number: number) => ({ key: `TT-${number}` }) },
    client: {
      run: async (fn: (o: unknown) => unknown) =>
        fn({
          rest: { issues: { listComments: "listComments" } },
          paginate: async (_route: unknown, params: { issue_number: number }) => {
            read.push(params.issue_number);
            return (comments[params.issue_number] ?? []).map((c) => ({
              body: c.body,
              user: { login: c.login },
            }));
          },
        }),
    },
  } as unknown as GithubService;
  return { github, read };
}

function contextFor(project: Project, tracker: TestTracker, github: GithubService) {
  const issues = new TrackerFactoryIssues({
    trackers: new TrackerRegistry([tracker]),
    projects: { get: () => project },
    github,
  });
  return {
    ctx: { codeHost: new GithubFactoryCodeHost(github), issues } as unknown as FactoryContext,
    issues,
  };
}

describe("evidence on a project whose tracker is not GitHub (CDEN-90)", () => {
  it("never reads the tracker issue's number on GitHub, and finds the evidence on the tracker", async () => {
    const project = projectWith(ITSAPLAN);
    const tt = new TestTracker({ login: "codeden" });
    const issue = tt.seed(project, { title: "Fix export", author: "ann" });
    // GitHub's #1 is an unrelated thread that carries CodeDen's evidence for something else.
    const { github, read } = fakeGithub({
      7: [{ login: "codeden-gh", body: SCREENSHOT }],
      [issue.number]: [{ login: "codeden-gh", body: TESTS }],
    });
    const { ctx, issues } = contextFor(project, tt, github);
    await issues.comment(project.id, issue.number, TESTS); // attach_evidence, on the tracker
    tt.addComment(project, issue, "mallory", SCREENSHOT); // not CodeDen's: doesn't count

    const found = await findEvidence(ctx, project.id, 7, issue.number);

    expect(read).toEqual([7]);
    expect(found).toEqual({ screenshots: true, testOutput: true });
  });

  it("finds nothing on the tracker issue that isn't CodeDen's", async () => {
    const project = projectWith(ITSAPLAN);
    const tt = new TestTracker({ login: "codeden" });
    const issue = tt.seed(project, { title: "Fix export", author: "ann" });
    const { github, read } = fakeGithub({});
    const { ctx } = contextFor(project, tt, github);
    tt.addComment(project, issue, "mallory", TESTS);

    expect(await findEvidence(ctx, project.id, 7, issue.number)).toEqual({
      screenshots: false,
      testOutput: false,
    });
    expect(read).toEqual([7]);
  });
});

describe("whose evidence counts (CDEN-124)", () => {
  const none = () => ({ screenshots: false, testOutput: false });

  it("on itsaplan, takes CodeDen's account by user id, never a lookalike display name", () => {
    // What ItsaplanSync.newComments gives: a non-member named like the agent has no author and
    // isn't CodeDen's account; the mapped agent's comment is, by its user id.
    const lookalike = { author: "codeden", body: SCREENSHOT, byCodedenAccount: false };
    const found = none();
    addEvidence(
      found,
      [lookalike, { author: null, body: TESTS, byCodedenAccount: false }],
      "codeden",
    );
    expect(found).toEqual(none());

    addEvidence(found, [{ author: "codeden", body: TESTS, byCodedenAccount: true }], "codeden");
    expect(found).toEqual({ screenshots: false, testOutput: true });
    // The user id decides even when the name says otherwise, or nobody's login is known.
    addEvidence(found, [{ author: "Qwenny", body: SCREENSHOT, byCodedenAccount: true }], null);
    expect(found).toEqual({ screenshots: true, testOutput: true });
  });

  it("on GitHub, still goes by CodeDen's login (no user id from the adapter)", () => {
    const found = none();
    addEvidence(found, [{ author: "mallory", body: SCREENSHOT }], "codeden-gh");
    expect(found).toEqual(none());
    addEvidence(found, [{ author: "CodeDen-GH", body: TESTS }], "codeden-gh");
    expect(found).toEqual({ screenshots: false, testOutput: true });
    // Login unknown: any author, as before.
    addEvidence(found, [{ author: "someone", body: SCREENSHOT }], null);
    expect(found).toEqual({ screenshots: true, testOutput: true });
  });
});

describe("evidence on a GitHub project (parity)", () => {
  it.each([
    ["the GitHub tracker", { kind: "github" }],
    ["no tracker", null],
  ])("with %s, reads the PR and then the issue on GitHub, as before", async (_name, tracker) => {
    const project = projectWith(tracker);
    const tt = new TestTracker({ kind: "github", capabilities: GITHUB_CAPABILITIES });
    const { github, read } = fakeGithub({
      7: [{ login: "someone", body: SCREENSHOT }],
      3: [{ login: "CodeDen-GH", body: `${SCREENSHOT}\n${TESTS}` }],
    });
    const { ctx } = contextFor(project, tt, github);

    const found = await findEvidence(ctx, project.id, 7, 3);

    expect(read).toEqual([7, 3]);
    expect(found).toEqual({ screenshots: true, testOutput: true });
  });
});

describe("issues on the code host (CDEN-38)", () => {
  it("routes by issuesOnCodeHost, not by native PR linking", async () => {
    // A tracker with its own numbering that GitHub links natively (Linear or Jira style).
    const project = projectWith(ITSAPLAN);
    const tt = new TestTracker({ login: "codeden", capabilities: { nativePrLinking: true } });
    const issue = tt.seed(project, { title: "Fix export", author: "ann" });
    const { github, read } = fakeGithub({ [issue.number]: [{ login: "codeden-gh", body: TESTS }] });
    const { ctx, issues } = contextFor(project, tt, github);

    expect(issues.issueOnCodeHost(project.id)).toBe(false);
    await findEvidence(ctx, project.id, 7, issue.number);
    expect(read).toEqual([7]);
  });

  it("puts the GitHub tracker's issues on the code host", () => {
    const project = projectWith({ kind: "github" });
    const tt = new TestTracker({ kind: "github", capabilities: GITHUB_CAPABILITIES });
    const { issues } = contextFor(project, tt, fakeGithub({}).github);
    expect(GITHUB_CAPABILITIES.issuesOnCodeHost).toBe(true);
    expect(issues.issueOnCodeHost(project.id)).toBe(true);
  });
});
