import type { Project } from "@codeden/contracts";
import { GithubIssuesTracker } from "../src/services/trackers/github/tracker";
import { TestTracker } from "../src/services/trackers/testing/test-tracker";
import { createGithubEnv } from "./support/github-env";
import { describeTrackerContract } from "./support/tracker-contract";

/** CDEN-18: every tracker adapter passes the same contract. */

describeTrackerContract("GithubIssuesTracker (fake GitHub)", () => {
  const env = createGithubEnv();
  let nextCommentId = 9000;
  return {
    tracker: new GithubIssuesTracker({
      client: env.service.client,
      store: env.service.data,
      events: env.store,
    }),
    project: env.githubProject,
    seed: ({ title, body = "", labels = [], author = "octo" }) => {
      const issue = env.gh.addIssue({ title, body, labels, author });
      return { number: issue.number, key: `#${issue.number}` };
    },
    touch: (ref) => env.gh.touch(ref.number, (i) => Object.assign(i, { title: `${i.title}!` })),
    addComment: (ref, author, body) =>
      env.gh.touch(ref.number, (i) =>
        i.comments.push({ id: nextCommentId++, author, body, createdAt: env.gh.tick() }),
      ),
    defineLabel: (name) => env.gh.repoLabels.add(name),
    close: () => env.close(),
  };
});

const project = { id: "p-test", name: "Test" } as Project;

describeTrackerContract("TestTracker", () => {
  const tracker = new TestTracker();
  tracker.addPhase(project, {
    id: "cycle-1",
    name: "Cycle 1",
    startsAt: "2026-11-01T00:00:00.000Z",
    endsAt: null,
  });
  return {
    tracker,
    project,
    seed: (issue) => tracker.seed(project, issue),
    touch: (ref) => tracker.touch(project, ref),
    addComment: (ref, author, body) => tracker.addComment(project, ref, author, body),
    defineLabel: (name) => tracker.defineLabel(project, name),
    close: () => {},
  };
});
