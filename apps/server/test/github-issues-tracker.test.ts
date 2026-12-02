import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { GithubIssuesTracker } from "../src/services/trackers/github/tracker";
import type { IssueTracker } from "../src/services/trackers/types";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/** CDEN-13: GitHub Issues behind the tracker seam, over the same code `GithubService` uses. */

let env: GithubEnv;
let tracker: IssueTracker;
beforeEach(() => {
  env = createGithubEnv();
  tracker = new GithubIssuesTracker({
    client: env.service.client,
    store: env.service.data,
    events: env.store,
  });
});
afterEach(() => env.close());

const ref = (number: number) => ({ number, key: `#${number}` });

describe("GithubIssuesTracker", () => {
  it("has no lifecycle capabilities and links PRs with `Fixes #N`", () => {
    expect(tracker.kind).toBe("github");
    expect(tracker.capabilities).toMatchObject({
      labels: true,
      stateReasons: true,
      conditionalPolling: true,
      issueTypes: false,
      hierarchy: 0,
      phases: false,
      dependencies: false,
      checklists: false,
      priority: false,
    });
    expect(tracker.listPhases).toBeUndefined();
    expect(tracker.setChecklistItem).toBeUndefined();
    expect(tracker.link).toBeUndefined();
    expect(tracker.closingKeywordFor(ref(12))).toBe("Fixes #12");
    expect(tracker.parseClosingRefs("Fixes #3, closes: #4 and refs #5. Resolved #3")).toEqual([
      "#3",
      "#4",
    ]);
  });

  it("syncs a baseline, then answers 304 as unchanged and lists what moved", async () => {
    const project = env.githubProject;
    env.gh.addIssue({ title: "Bug", labels: ["bug"] });
    env.gh.addPr("codeden/task-1", { body: "Fixes #1" });

    const first = await tracker.sync(project, null);
    expect(first.changed).toBe(true);
    expect(first.issues.map((i) => [i.key, i.title, i.tracker])).toEqual([["#1", "Bug", "github"]]);

    const second = await tracker.sync(project, first.cursor);
    const idle = await tracker.sync(project, second.cursor);
    expect(idle).toEqual({ issues: [], cursor: second.cursor, changed: false });

    await tracker.setStatus(project, ref(1), "completed");
    const after = await tracker.sync(project, idle.cursor);
    expect(after.changed).toBe(true);
    expect(after.issues.map((i) => [i.number, i.state])).toEqual([[1, "closed"]]);
    const patch = env.gh.requests.find((r) => r.method === "PATCH");
    expect(patch?.body).toMatchObject({ state: "closed", state_reason: "completed" });
  });

  it("comments with CodeDen's marker and reads comments after a count without it", async () => {
    const project = env.githubProject;
    env.gh.addIssue({ title: "Bug" });
    await tracker.comment(project, ref(1), "first");
    const posted = await tracker.comment(project, ref(1), "second");
    expect(posted.id).toMatch(/^\d+$/);

    const comments = await tracker.newComments(project, ref(1), 1);
    expect(comments.map((c) => c.body)).toEqual(["second"]);
    expect((await tracker.getIssue(project, ref(1))).recentComments).toHaveLength(2);
  });

  it("refuses a local-only project", async () => {
    await expect(tracker.sync(env.localProject, null)).rejects.toMatchObject({
      code: "not_a_github_project",
    });
  });
});

describe("tracker_issues projection", () => {
  it("keeps an adapter's `extra` when an issue event updates the row", async () => {
    env.gh.addIssue({ title: "Bug" });
    await env.service.syncNow(env.githubProject.id);
    env.db.client
      .prepare("UPDATE tracker_issues SET extra = ? WHERE project_id = ? AND number = 1")
      .run(JSON.stringify({ rev: 7 }), env.githubProject.id);

    await env.service.labelIssue(env.githubProject.id, 1, { add: ["bug"], remove: [] });

    const row = env.db.client
      .prepare("SELECT labels, extra FROM tracker_issues WHERE project_id = ? AND number = 1")
      .get(env.githubProject.id) as { labels: string; extra: string | null };
    expect(JSON.parse(row.labels)).toEqual(["bug"]);
    expect(JSON.parse(row.extra ?? "null")).toEqual({ rev: 7 });
  });
});
