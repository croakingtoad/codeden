import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  EventEnvelope,
  GitHubIssueRef,
  GithubIssue,
  GithubIssueComment,
  GithubIssueDetails,
  IssueRef,
  issueKeyOfWorkKey,
  issueWorkKey,
  Project,
  ProjectTracker,
  TrackerComment,
  TrackerIssue,
  TrackerIssueDetails,
  TrackerPhase,
  TrackerStatus,
  WorkKey,
} from "../src";
import { sampleProject } from "./fixtures";

/** The event log recorded on v0.7.12, before trackers were pluggable (CDEN-9). */
const baseline = JSON.parse(
  readFileSync(
    new URL("../../../apps/server/test/fixtures/parity-baseline/event-log.json", import.meta.url),
    "utf8",
  ),
) as { events: unknown[] };

const ts = "2026-11-07T10:00:00.000Z";

describe("v0.7.12 payloads parse with GitHub defaults", () => {
  const events = baseline.events.map((e) => EventEnvelope.parse(e));

  it("parses every event in the baseline log", () => {
    expect(events.length).toBe(baseline.events.length);
    expect(new Set(events.map((e) => e.type))).toEqual(
      new Set([
        "project.created",
        "project.updated",
        "github.synced",
        "issue.opened",
        "issue.labeled",
        "issue.updated",
        "issue.commented",
        "pr.opened",
        "pr.updated",
        "pr.merged",
        "session.created",
      ]),
    );
  });

  it("reads old issues as GitHub issues keyed #<number>, lifecycle fields absent", () => {
    const issues = events.flatMap((e) =>
      e.type === "github.synced"
        ? e.payload.issues
        : e.type.startsWith("issue.")
          ? [(e.payload as { issue: TrackerIssue }).issue]
          : [],
    );
    expect(issues.length).toBeGreaterThan(0);
    for (const issue of issues) {
      expect(issue.tracker).toBe("github");
      expect(issue.key).toBe(`#${issue.number}`);
      expect(issue.parentKey).toBeUndefined();
      expect(issue.phase).toBeUndefined();
    }
  });

  it("reads old projects with the GitHub tracker", () => {
    const projects = events.flatMap((e) =>
      e.type === "project.created" || e.type === "project.updated" ? [e.payload.project] : [],
    );
    expect(projects.length).toBeGreaterThan(0);
    for (const p of projects) expect(p.tracker).toEqual({ kind: "github" });
  });

  it("keeps old session issue links unchanged", () => {
    const links = events.flatMap((e) =>
      e.type === "session.created" && e.payload.session.issue ? [e.payload.session.issue] : [],
    );
    expect(links.length).toBeGreaterThan(0);
    const raw = baseline.events.flatMap((e) => {
      const s = (e as { type: string; payload: { session?: { issue: unknown } } }).payload.session;
      return (e as { type: string }).type === "session.created" && s?.issue ? [s.issue] : [];
    });
    expect(links).toEqual(raw);
  });
});

describe("tracker contracts", () => {
  const issue: TrackerIssue = {
    projectId: "p1",
    tracker: "itsaplan",
    number: 12,
    key: "CDEN-12",
    externalId: "386",
    title: "Contracts",
    state: "open",
    url: "https://plan.example.com/CDEN/issues/12",
    labels: ["api"],
    author: "marty",
    body: null,
    comments: 1,
    createdAt: ts,
    updatedAt: ts,
    closedAt: null,
    sessionIds: [],
    type: "feature",
    typeName: "Story",
    parentKey: "CDEN-2",
    childCount: 0,
    openChildCount: 0,
    blockedBy: ["CDEN-9"],
    issueLinks: [
      { from: "CDEN-9", to: "CDEN-12", kind: "blocks" },
      { from: "CDEN-12", to: "CDEN-7", kind: "duplicates" },
    ],
    phase: { id: "c1", name: "Cycle 1", startsAt: ts, endsAt: null },
    initiative: "Pluggable trackers",
    initiativeId: "2",
    priority: "high",
    assignee: "patrick",
    delegate: null,
    statusName: "In progress",
    checklist: { done: 1, total: 3 },
  };

  it("round-trips an issue with its lifecycle fields", () => {
    expect(TrackerIssue.parse(JSON.parse(JSON.stringify(issue)))).toEqual(issue);
    expect(TrackerIssue.safeParse({ ...issue, type: "epic" }).success).toBe(false);
    expect(TrackerIssue.safeParse({ ...issue, tracker: "jira" }).success).toBe(false);
    const badLink = { from: "CDEN-1", to: "CDEN-2", kind: "parent" };
    expect(TrackerIssue.safeParse({ ...issue, issueLinks: [badLink] }).success).toBe(false);
  });

  it("round-trips the lifecycle events (FR-L5)", () => {
    const moved = { ...issue, stateType: "started" as const };
    const payloads = [
      {
        type: "issue.status_changed",
        payload: {
          issue: moved,
          status: "In progress",
          stateType: "started",
          previousStatus: "Todo",
        },
      },
      { type: "issue.unblocked", payload: { issue, by: "CDEN-9" } },
      { type: "issue.children_completed", payload: { issue, by: "CDEN-13" } },
    ];
    for (const p of payloads) {
      const event = { seq: 1, sessionId: null, ts, ...p };
      expect(EventEnvelope.parse(JSON.parse(JSON.stringify(event)))).toEqual(event);
    }
    const bad = { ...payloads[0]?.payload, stateType: "doing" };
    const parsed = EventEnvelope.safeParse({
      seq: 1,
      sessionId: null,
      ts,
      ...payloads[0],
      payload: bad,
    });
    expect(parsed.success).toBe(false);
  });

  it("round-trips details and comments", () => {
    const comment: TrackerComment = {
      id: 7,
      author: "marty",
      body: "Looks good",
      createdAt: ts,
      url: "https://plan.example.com/CDEN/issues/12#c7",
    };
    const details: TrackerIssueDetails = { ...issue, recentComments: [comment] };
    expect(TrackerIssueDetails.parse(JSON.parse(JSON.stringify(details)))).toEqual(details);
  });

  it("round-trips a comment's fromCodeden, and comments written without it (CDEN-32)", () => {
    const base = {
      id: 7,
      author: "codeden",
      body: "Triage",
      createdAt: ts,
      url: "https://x.test/c/7",
    };
    const own: TrackerComment = { ...base, fromCodeden: true };
    expect(TrackerComment.parse(JSON.parse(JSON.stringify(own)))).toEqual(own);
    expect(TrackerComment.parse(base)).toEqual(base);
    expect(TrackerComment.safeParse({ ...base, fromCodeden: "yes" }).success).toBe(false);
    // CDEN-124: whether CodeDen's account wrote it, by user id; absent where the adapter can't say.
    const agent: TrackerComment = { ...base, fromCodeden: true, byCodedenAccount: true };
    expect(TrackerComment.parse(JSON.parse(JSON.stringify(agent)))).toEqual(agent);
    expect(TrackerComment.parse(base).byCodedenAccount).toBeUndefined();
    expect(TrackerComment.safeParse({ ...base, byCodedenAccount: 1 }).success).toBe(false);
  });

  it("parses phases and statuses", () => {
    expect(TrackerPhase.parse({ id: "1", name: "Q1", startsAt: null, endsAt: null }).name).toBe(
      "Q1",
    );
    expect(TrackerStatus.options).toEqual(["unstarted", "started", "completed", "canceled"]);
  });

  it("keeps the GitHub names as aliases", () => {
    expect(GithubIssue).toBe(TrackerIssue);
    expect(GithubIssueDetails).toBe(TrackerIssueDetails);
    expect(GithubIssueComment).toBe(TrackerComment);
    expect(GitHubIssueRef).toBe(IssueRef);
  });

  it("round-trips issue refs with and without a key", () => {
    const legacy = { number: 3, url: "https://github.com/acme/widgets/issues/3", title: "Bug" };
    expect(IssueRef.parse(legacy)).toEqual(legacy);
    const ref: IssueRef = {
      number: 12,
      url: "https://plan.example.com/CDEN/issues/12",
      key: "CDEN-12",
      tracker: "itsaplan",
    };
    expect(IssueRef.parse(JSON.parse(JSON.stringify(ref)))).toEqual(ref);
  });

  it("accepts issue:<key> work keys and reads legacy issue:<n> as #<n>", () => {
    expect(WorkKey.parse(issueWorkKey("CDEN-12"))).toBe("issue:CDEN-12");
    expect(WorkKey.safeParse("issue:#142").success).toBe(true);
    expect(issueKeyOfWorkKey("issue:CDEN-12")).toBe("CDEN-12");
    expect(issueKeyOfWorkKey("issue:142")).toBe("#142");
    expect(issueKeyOfWorkKey("issue:#142")).toBe("#142");
    expect(issueKeyOfWorkKey("pr:57")).toBeNull();
    expect(issueKeyOfWorkKey("automation:issue:1")).toBeNull();
  });

  it("defaults the project tracker by kind and round-trips itsaplan", () => {
    const { tracker: _t, ...old } = sampleProject;
    expect(Project.parse(old).tracker).toEqual({ kind: "github" });
    const { github: _g, ...rest } = old as typeof old & { github: unknown };
    expect(Project.parse({ ...rest, kind: "local" }).tracker).toBeNull();

    const itsaplan: ProjectTracker = {
      kind: "itsaplan",
      baseUrl: "https://plan.example.com",
      projectKey: "CDEN",
      identity: { itsaplanUserId: "u1", username: "codeden", actsAs: "pm" },
      missingLabels: "create",
    };
    const local = Project.parse({ ...rest, kind: "local", tracker: itsaplan });
    expect(local.tracker).toEqual(itsaplan);
    expect(
      ProjectTracker.safeParse({ ...itsaplan, identity: { itsaplanUserId: "u1", username: "x" } })
        .data,
    ).toEqual({ ...itsaplan, identity: { itsaplanUserId: "u1", username: "x", actsAs: "pm" } });
    expect(ProjectTracker.safeParse({ kind: "jira" }).success).toBe(false);
  });
});
