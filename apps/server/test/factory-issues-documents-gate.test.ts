import { FactoryLimits, Project } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { TrackerFactoryIssues } from "../src/services/factory/issues-port";
import type { GithubService } from "../src/services/github/github-service";
import type { TrackerRegistry } from "../src/services/trackers/registry";
import type { IssueTracker } from "../src/services/trackers/types";

/**
 * CDEN-179: `linkedDocuments` and `attachDocument` reach the tracker only when its
 * `capabilities.documents` is on, even if the tracker has the methods.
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

const ref = { number: 7, key: "TT-7" };
const doc = { title: "Spec", content: "Body", spec: true };
const linked = [{ id: "d1", title: "Epic spec" }];
const attached = { id: "d2", title: "Spec" };

function fakeTracker(documents: boolean) {
  const calls: { method: string; args: unknown[] }[] = [];
  const tracker = {
    kind: "itsaplan",
    capabilities: { documents },
    linkedDocuments: async (...args: unknown[]) => {
      calls.push({ method: "linkedDocuments", args });
      return linked;
    },
    attachDocument: async (...args: unknown[]) => {
      calls.push({ method: "attachDocument", args });
      return attached;
    },
  } as unknown as IssueTracker;
  return { tracker, calls };
}

function port(tracker: IssueTracker | null) {
  return new TrackerFactoryIssues({
    trackers: { forProject: () => tracker } as unknown as TrackerRegistry,
    projects: { get: () => project },
    github: { data: { issue: () => ({ key: ref.key }) } } as unknown as GithubService,
  });
}

describe("documents capability gate in TrackerFactoryIssues (CDEN-179)", () => {
  it("skips the tracker's document methods when capabilities.documents is off", async () => {
    const { tracker, calls } = fakeTracker(false);
    const issues = port(tracker);
    expect(await issues.linkedDocuments(project.id, ref.number)).toEqual([]);
    expect(await issues.attachDocument(project.id, ref.number, doc)).toBeNull();
    expect(calls).toEqual([]);
  });

  it("calls the tracker with the project and issue ref when capabilities.documents is on", async () => {
    const { tracker, calls } = fakeTracker(true);
    const issues = port(tracker);
    expect(await issues.linkedDocuments(project.id, ref.number)).toBe(linked);
    expect(await issues.attachDocument(project.id, ref.number, doc)).toBe(attached);
    expect(calls).toEqual([
      { method: "linkedDocuments", args: [project, ref] },
      { method: "attachDocument", args: [project, ref, doc] },
    ]);
  });

  it("returns nothing for a project without a tracker", async () => {
    const issues = port(null);
    expect(await issues.linkedDocuments(project.id, ref.number)).toEqual([]);
    expect(await issues.attachDocument(project.id, ref.number, doc)).toBeNull();
  });
});
