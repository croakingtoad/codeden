import type { TrackerRef } from "./types";

/** The issue projection, as far as refs need it (`GithubStore` fills it for every tracker). */
export interface IssueKeys {
  issue(projectId: string, number: number): { key: string } | undefined;
}

/**
 * The ref of a project's issue by its number: its key from the projection, or `unsyncedRef` for
 * a number the projection lacks (not synced yet, or a GitHub PR).
 */
export function issueRef(store: IssueKeys, projectId: string, number: number): TrackerRef {
  const key = store.issue(projectId, number)?.key;
  return key ? { number, key } : unsyncedRef(number);
}

/** The ref of an issue the projection lacks: its key reads `#N`, GitHub's key. */
export function unsyncedRef(number: number): TrackerRef {
  return { number, key: `#${number}` };
}
