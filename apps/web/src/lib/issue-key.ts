/** A link to a tracker issue: anything with its number and, once trackers are pluggable, its key. */
export interface KeyedIssue {
  number: number;
  key?: string | null | undefined;
}

/**
 * How the UI names a tracker issue (FR-U2): by its tracker key (`CDEN-12` in itsaplan, `#12` on
 * GitHub). Links written before trackers were pluggable carry no key; they are GitHub issues, so
 * they read `#<number>` as before. Pull requests keep their own `#N` / `PR #N` and never use this.
 */
export function issueKey(issue: KeyedIssue): string {
  return issue.key || `#${issue.number}`;
}

/** The key in a compact badge, which never showed GitHub's `#`: `142`, `CDEN-12`. */
export function issueBadgeKey(issue: KeyedIssue): string {
  return issueKey(issue).replace(/^#/, "");
}

/** "Issue CDEN-12" / "Issue #12". */
export function issueLabel(issue: KeyedIssue): string {
  return `Issue ${issueKey(issue)}`;
}
