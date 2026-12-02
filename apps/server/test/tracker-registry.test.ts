import { ProjectTracker, type TrackerKind } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { TrackerRegistry } from "../src/services/trackers/registry";
import type { IssueTracker, TrackerCapabilities } from "../src/services/trackers/types";

const noCapabilities: TrackerCapabilities = {
  labels: false,
  createLabels: false,
  stateReasons: false,
  issueTypes: false,
  hierarchy: 0,
  phases: false,
  dependencies: false,
  checklists: false,
  priority: false,
  conditionalPolling: false,
  nativePrLinking: false,
  runnerClaim: false,
};

/** Test-only: a tracker that only knows its kind; the registry never calls its methods. */
function fakeTracker(kind: TrackerKind): IssueTracker {
  const unused = () => Promise.reject(new Error("not used by registry tests"));
  return {
    kind,
    capabilities: noCapabilities,
    sync: unused,
    newComments: unused,
    viewerLogin: unused,
    getIssue: unused,
    issueAuthor: unused,
    commenters: unused,
    createIssue: unused,
    comment: unused,
    setLabels: unused,
    setStatus: unused,
    issueUrl: (_project, ref) => `https://tracker.test/${ref.key}`,
    closingKeywordFor: (ref) => `Fixes ${ref.key}`,
    parseClosingRefs: () => [],
  };
}

const itsaplan = ProjectTracker.parse({
  kind: "itsaplan",
  baseUrl: "https://plan.example.test",
  projectKey: "CDEN",
  identity: { itsaplanUserId: "u1", username: "codeden" },
  missingLabels: "skip",
});

describe("TrackerRegistry", () => {
  const github = fakeTracker("github");
  const plan = fakeTracker("itsaplan");
  const registry = new TrackerRegistry([github, plan]);

  it("resolves a project's tracker from its tracker config", () => {
    expect(registry.forProject({ tracker: { kind: "github" } })).toBe(github);
    expect(registry.forProject({ tracker: itsaplan })).toBe(plan);
  });

  it("gives no tracker, without throwing, to a project with none", () => {
    expect(registry.forProject({ tracker: null })).toBeNull();
  });

  it("gives no tracker to a project whose tracker kind has no adapter", () => {
    const githubOnly = new TrackerRegistry([github]);
    expect(githubOnly.forProject({ tracker: itsaplan })).toBeNull();
    expect(new TrackerRegistry().forProject({ tracker: { kind: "github" } })).toBeNull();
  });

  it("looks trackers up by kind", () => {
    expect(registry.get("itsaplan")).toBe(plan);
    expect(new TrackerRegistry().get("github")).toBeNull();
  });
});
