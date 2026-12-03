import type { BreakdownRevision, IssueRef } from "@codeden/contracts";
import { ago } from "./helpers";

/** The epic the mock PM broke down, in an itsaplan project (FR-L8). */
export const BREAKDOWN_EPIC: IssueRef = {
  number: 12,
  key: "NOTES-12",
  url: "https://plan.example.com/notes/issues/NOTES-12",
  tracker: "itsaplan",
};

const proposal = {
  projectId: "p-notes",
  issueKey: "NOTES-12",
  issueNumber: 12,
  extendsRevision: null,
};

const children = [
  {
    title: "Store notes as Markdown files with front matter",
    body: "One file per note under the notes folder; tags and dates in YAML front matter.",
    checklist: ["Read and write front matter", "Migrate the existing JSON store"],
    type: "feature" as const,
    phase: "Foundation",
    blockedBy: [],
  },
  {
    title: "Full-text search across notes",
    body: "`notes search <query>` ranks matches by title, then body.",
    checklist: ["Index on write", "Rank title matches first", "Highlight the match"],
    type: "feature" as const,
    phase: "Search",
    blockedBy: [0],
  },
  {
    title: "Filter search results by tag",
    body: "`--tag` narrows a search to notes carrying every given tag.",
    checklist: [],
    type: "task" as const,
    phase: "Search",
    blockedBy: [0, 1],
  },
];

/**
 * Two revisions of NOTES-12's breakdown: the first had changes asked for, the second waits for
 * a decision in the inbox.
 */
export const breakdownRevisions: BreakdownRevision[] = [
  {
    ...proposal,
    revision: 1,
    children: children.slice(0, 2),
    proposedAt: ago(90),
    decision: {
      state: "changes_requested",
      by: "user",
      at: ago(70),
      feedback: "Split tag filtering out of search into its own task.",
      createdKeys: [],
    },
    superseded: true,
  },
  {
    ...proposal,
    revision: 2,
    children,
    proposedAt: ago(26),
    decision: null,
    superseded: false,
  },
];
