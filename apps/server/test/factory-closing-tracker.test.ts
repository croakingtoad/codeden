import { FactoryLimits, Project } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { GithubFactoryCodeHost, type MergedPr } from "../src/services/factory/github-port";
import { TrackerFactoryIssues } from "../src/services/factory/issues-port";
import type { GithubService } from "../src/services/github/github-service";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { TestTracker } from "../src/services/trackers/testing/test-tracker";

/**
 * CDEN-29: the factory asks the project's tracker which merged PR closed an issue. A tracker
 * GitHub links natively keeps GitHub's own links ("Fixes #n"); any other reads its closing
 * keywords ("Fixes TT-1") from the PR, and a GitHub "#n" link never closes its issue number n.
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

function port(tracker: TestTracker) {
  return new TrackerFactoryIssues({
    trackers: new TrackerRegistry([tracker]),
    projects: { get: () => project },
    github: {} as GithubService,
  });
}

const merged = (text: string, linkedIssues: number[] = []): MergedPr => ({
  ref: { number: 40, url: "https://github.com/acme/app/pull/40", state: "merged", title: text },
  linkedIssues,
  text,
});

describe("which merged PR closed a tracker issue (CDEN-29)", () => {
  const issue = { number: 1, key: "TT-1" };

  it("reads the tracker's closing keywords when the tracker isn't linked natively", () => {
    const issues = port(new TestTracker());
    expect(issues.closes(project.id, issue, merged("Export fix\nFixes TT-1"))).toBe(true);
    expect(issues.closes(project.id, issue, merged("fixes tt-1"))).toBe(true);
    expect(issues.closes(project.id, issue, merged("Fixes TT-12"))).toBe(false);
    // GitHub's own link to its issue #1 is not the tracker's TT-1.
    expect(issues.closes(project.id, issue, merged("Fixes #1", [1]))).toBe(false);
  });

  it("keeps the code host's own links when the tracker is linked natively (GitHub)", () => {
    const issues = port(new TestTracker({ capabilities: { nativePrLinking: true } }));
    const gh = { number: 1, key: "#1" };
    expect(issues.closes(project.id, gh, merged("Some title", [1]))).toBe(true);
    expect(issues.closes(project.id, gh, merged("Fixes #1 in the title only"))).toBe(false);
  });

  it("keeps the code host's own links for a GitHub project without a tracker", () => {
    const noTracker = Project.parse({ ...project, tracker: null });
    const issues = new TrackerFactoryIssues({
      trackers: new TrackerRegistry([new TestTracker()]),
      projects: { get: () => noTracker },
      github: {} as GithubService,
    });
    const gh = { number: 1, key: "#1" };
    expect(issues.closes(noTracker.id, gh, merged("Some title", [1]))).toBe(true);
    expect(issues.closes(noTracker.id, gh, merged("Some title", [2]))).toBe(false);
  });

  it("gives the tracker the merged PRs' titles and commit headlines", () => {
    const pr = (number: number, state: string) => ({
      number,
      url: `https://github.com/acme/app/pull/${number}`,
      state,
      title: `PR ${number}`,
      linkedIssues: [number],
      commits: [{ sha: "a1", message: "Fixes TT-1" }],
    });
    const host = new GithubFactoryCodeHost({
      data: { prs: () => [pr(40, "merged"), pr(41, "closed")] },
    } as unknown as GithubService);
    const prs = host.mergedPrs(project.id);
    expect(prs.map((p) => p.ref.number)).toEqual([40]);
    const [first] = prs;
    expect(first).toMatchObject({ linkedIssues: [40], text: "PR 40\nFixes TT-1" });
    if (first) expect(port(new TestTracker()).closes(project.id, issue, first)).toBe(true);
  });
});
