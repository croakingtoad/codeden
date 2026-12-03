import type { Project } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { MemorySecretStore } from "../src/services/secrets";
import { GithubIssuesTracker } from "../src/services/trackers/github/tracker";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import {
  TestTracker,
  type TestTrackerOptions,
} from "../src/services/trackers/testing/test-tracker";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanProject } from "./fakes/itsaplan";
import { createGithubEnv } from "./support/github-env";
import { type ContractHarness, describeTrackerContract } from "./support/tracker-contract";

/** CDEN-18: every tracker adapter passes the same contract. */

describeTrackerContract("GithubIssuesTracker (fake GitHub)", () => {
  const env = createGithubEnv();
  let nextCommentId = 9000;
  return {
    tracker: new GithubIssuesTracker({
      client: env.service.client,
      store: env.service.data,
      events: env.store,
      viewerLogin: () => env.service.viewerLogin(),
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

// CDEN-29: the itsaplan adapter over the in-process fake itsaplan.
describeTrackerContract("ItsaplanTracker (fake itsaplan)", () => {
  const fake = new FakeItsaplan();
  fake.addCycle("Cycle 1", "2026-12-01", "2026-12-14");
  const secrets = new MemorySecretStore();
  void secrets.set("itsaplan.token", fake.key);
  const idOf = (ref: { number: number }) => {
    const issue = fake.byNumber(ref.number);
    if (!issue) throw new Error(`no issue ${ref.number}`);
    return issue.id;
  };
  return {
    tracker: new ItsaplanTracker({
      secrets,
      savedBaseUrl: () => FAKE_ITSAPLAN_URL,
      fetch: fake.fetch,
    }),
    project: itsaplanProject(fake),
    seed: ({ title, body = "", labels = [], author = "octo" }) => {
      const issue = fake.addIssue({ title, description: body || null, labels, author });
      return { number: issue.sequenceNumber, key: `${fake.projectKey}-${issue.sequenceNumber}` };
    },
    touch: (ref) =>
      fake.touch(idOf(ref), (i) => {
        i.title = `${i.title}!`;
      }),
    addComment: (ref, author, body) => {
      fake.addComment(idOf(ref), author, body);
    },
    defineLabel: (name) => {
      fake.label(name);
    },
    close: () => {},
  };
});

const project = { id: "p-test", name: "Test" } as Project;

function testTrackerHarness(opts?: TestTrackerOptions): () => ContractHarness {
  return () => {
    const tracker = new TestTracker(opts);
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
  };
}

describeTrackerContract("TestTracker", testTrackerHarness());

// CDEN-74: a capability that is off takes its method away.
describeTrackerContract(
  "TestTracker (no phases, checklists or dependencies)",
  testTrackerHarness({ capabilities: { phases: false, checklists: false, dependencies: false } }),
);

describe("TestTracker", () => {
  it("reports the blocker as changed when an issue is created blocked by it (CDEN-74)", async () => {
    const tracker = new TestTracker();
    const blocker = tracker.seed(project, { title: "First" });
    const { cursor } = await tracker.sync(project, null);
    const created = await tracker.createIssue(project, {
      title: "Then",
      body: "",
      labels: [],
      blockedBy: [blocker.key],
    });
    const result = await tracker.sync(project, cursor);
    expect(result.issues.map((i) => i.key).sort()).toEqual([blocker.key, created.key].sort());
    const links = (await tracker.getIssue(project, blocker)).links;
    expect(links).toContainEqual({ kind: "blocks", key: created.key });
  });
});
