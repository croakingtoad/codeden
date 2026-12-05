import type { GithubIssue, Session, TrackerPhase } from "@codeden/contracts";
import { ago, ahead } from "./fixtures/helpers";
import type { MockWorld } from "./world";

/**
 * `?mock-itsaplan` (dev only): the local notes-cli project takes its issues from an itsaplan
 * project `NOTE` with a hierarchy, cycles, initiatives and a blocker, and its Export session works on
 * NOTE-14, so the Issues tab tree and the session header's `part of NOTE-10 · Cycle 2` can be
 * seen without a server. Off by default, so the mock and its tests read as before.
 */

const PROJECT = "p-notes";
const SESSION = "s-export";
const URL = "https://plan.example.com/projects/NOTE/issues";

export function itsaplanDemoOn(): boolean {
  return typeof window !== "undefined" && /[?&]mock-itsaplan\b/.test(window.location.search);
}

const cycle1: TrackerPhase = {
  id: "c1",
  name: "Cycle 1",
  startsAt: ago(60 * 24 * 14),
  endsAt: ago(60 * 24),
};
const cycle2: TrackerPhase = {
  id: "c2",
  name: "Cycle 2",
  startsAt: ago(60 * 24),
  endsAt: ahead(60 * 24 * 13),
};

function note(
  number: number,
  title: string,
  extra: Partial<GithubIssue> & { typeName: string },
): GithubIssue {
  return {
    projectId: PROJECT,
    tracker: "itsaplan",
    number,
    key: `NOTE-${number}`,
    title,
    state: "open",
    url: `${URL}/${number}`,
    labels: [],
    author: "maya-k",
    body: null,
    comments: 0,
    createdAt: ago(60 * 24 * 10),
    updatedAt: ago(30 + number * 7),
    closedAt: null,
    sessionIds: [],
    parentKey: null,
    childCount: 0,
    openChildCount: 0,
    blockedBy: [],
    phase: null,
    ...extra,
  };
}

/** NOTE's open issues: two epics with stories and subtasks across two cycles. */
export function itsaplanDemoIssues(): GithubIssue[] {
  return [
    note(10, "Sync notes between devices", {
      initiative: "Cross-device sync",
      initiativeId: "1",
      typeName: "Epic",
      childCount: 3,
      openChildCount: 2,
      phase: cycle2,
    }),
    note(13, "Conflict-free merge of concurrent edits", {
      initiative: "Cross-device sync",
      initiativeId: "1",
      typeName: "Story",
      parentKey: "NOTE-10",
      childCount: 2,
      openChildCount: 1,
      phase: cycle2,
      checklist: { done: 2, total: 4 },
    }),
    note(14, "Merge two edits of one paragraph", {
      initiative: "Cross-device sync",
      initiativeId: "1",
      typeName: "Subtask",
      parentKey: "NOTE-13",
      phase: cycle2,
      labels: ["sync"],
      sessionIds: [SESSION],
      comments: 3,
    }),
    note(16, "Device pairing with a QR code", {
      initiative: "Cross-device sync",
      initiativeId: "1",
      typeName: "Story",
      parentKey: "NOTE-10",
      phase: cycle2,
      blockedBy: ["NOTE-13"],
    }),
    note(20, "Export and import", {
      initiative: "Data portability",
      initiativeId: "2",
      typeName: "Epic",
      childCount: 2,
      openChildCount: 2,
      phase: cycle1,
    }),
    note(21, "Export a notebook to Markdown", {
      initiative: "Data portability",
      initiativeId: "2",
      typeName: "Story",
      parentKey: "NOTE-20",
      phase: cycle1,
    }),
    note(22, "Import from plain text files", {
      typeName: "Story",
      parentKey: "NOTE-20",
      blockedBy: ["NOTE-21"],
    }),
    note(25, "Crash when a note title is empty", { typeName: "Bug", type: "bug", labels: ["bug"] }),
  ];
}

/** Switch notes-cli to the itsaplan project and put its Export session on NOTE-14. */
export function applyItsaplanDemo(world: MockWorld): void {
  world.snapshot.projects = world.snapshot.projects.map((p) =>
    p.id === PROJECT
      ? {
          ...p,
          tracker: {
            kind: "itsaplan",
            baseUrl: "https://plan.example.com/api",
            projectKey: "NOTE",
            identity: { itsaplanUserId: "user-codeden", username: "codeden", actsAs: "pm" },
            missingLabels: "create",
          },
        }
      : p,
  );
  world.snapshot.sessions = world.snapshot.sessions.map(
    (s): Session =>
      s.id === SESSION
        ? {
            ...s,
            issue: {
              number: 14,
              key: "NOTE-14",
              url: `${URL}/14`,
              title: "Merge two edits of one paragraph",
              tracker: "itsaplan",
            },
          }
        : s,
  );
}
