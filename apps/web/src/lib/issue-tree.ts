import { type GithubIssue, initiativeKey, type TrackerPhase } from "@codeden/contracts";
import { issueKey } from "@/lib/issue-key";

/**
 * The Issues tab's lifecycle view (FR-U3, CDEN-46): epics, stories and subtasks as a tree, with
 * their cycle, initiative and blockers, filtered by cycle, type and initiative. Only a tracker that projects a hierarchy
 * (itsaplan) gets it; GitHub's issues carry none of these fields, so they stay a flat list.
 */

/** Whether the listed issues come from a tracker with a hierarchy (any issue has its fields). */
export function hasHierarchy(issues: readonly GithubIssue[]): boolean {
  return issues.some((i) => i.childCount != null || i.parentKey != null);
}

/** One row of the tree. `match` is false for a parent kept only to place a matching child. */
export interface IssueTreeNode {
  issue: GithubIssue;
  depth: number;
  children: IssueTreeNode[];
  match: boolean;
}

/**
 * What the tree is filtered by; null (or absent) shows everything. `NO_CYCLE` keeps issues in no
 * cycle, `NO_INITIATIVE` issues in no initiative. `initiative` is the initiative's `initiativeKey`
 * (its id, FR-L13).
 */
export interface IssueTreeFilter {
  phaseId: string | null;
  type: string | null;
  initiative?: string | null;
}

export const NO_CYCLE = "__none__";
export const NO_INITIATIVE = "__none__";

/** The type the filter and the row show: the tracker's own name (`Story`), else the normalised one. */
export function issueTypeName(issue: GithubIssue): string | null {
  return issue.typeName ?? issue.type ?? null;
}

function matches(issue: GithubIssue, filter: IssueTreeFilter): boolean {
  if (filter.phaseId !== null) {
    const id = issue.phase?.id ?? NO_CYCLE;
    if (id !== filter.phaseId) return false;
  }
  if (filter.type !== null && issueTypeName(issue) !== filter.type) return false;
  if (filter.initiative != null && (initiativeKey(issue) ?? NO_INITIATIVE) !== filter.initiative) {
    return false;
  }
  return true;
}

/**
 * The issues as a forest by `parentKey`. An issue whose parent isn't listed (closed, filtered
 * out by state) is a root. Roots keep the list's order; children read in their number order.
 * With a filter, an issue is kept when it or a descendant matches; a kept parent that doesn't
 * match itself is marked so the row can dim it.
 */
export function buildIssueTree(
  issues: readonly GithubIssue[],
  filter: IssueTreeFilter = { phaseId: null, type: null },
): IssueTreeNode[] {
  const byKey = new Map(issues.map((i) => [issueKey(i), i]));
  const children = new Map<string, GithubIssue[]>();
  const roots: GithubIssue[] = [];
  for (const issue of issues) {
    const parent = issue.parentKey;
    if (parent && parent !== issueKey(issue) && byKey.has(parent)) {
      const list = children.get(parent) ?? [];
      list.push(issue);
      children.set(parent, list);
    } else {
      roots.push(issue);
    }
  }
  // A parent cycle in bad data can't recurse forever: each key is placed once.
  const placed = new Set<string>();
  const build = (issue: GithubIssue, depth: number): IssueTreeNode | null => {
    const key = issueKey(issue);
    if (placed.has(key)) return null;
    placed.add(key);
    const kids = [...(children.get(key) ?? [])]
      .sort((a, b) => a.number - b.number)
      .map((c) => build(c, depth + 1))
      .filter((n): n is IssueTreeNode => n !== null);
    const match = matches(issue, filter);
    if (!match && kids.length === 0) return null;
    return { issue, depth, children: kids, match };
  };
  return roots.map((r) => build(r, 0)).filter((n): n is IssueTreeNode => n !== null);
}

/** The tree in display order, depth first. */
export function flattenTree(nodes: readonly IssueTreeNode[]): IssueTreeNode[] {
  return nodes.flatMap((n) => [n, ...flattenTree(n.children)]);
}

/** The cycles the listed issues are in, earliest first, for the cycle filter. */
export function issuePhases(issues: readonly GithubIssue[]): TrackerPhase[] {
  const byId = new Map<string, TrackerPhase>();
  for (const i of issues) if (i.phase) byId.set(i.phase.id, i.phase);
  return [...byId.values()].sort(
    (a, b) =>
      (a.startsAt ?? "").localeCompare(b.startsAt ?? "") ||
      a.name.localeCompare(b.name, undefined, { numeric: true }),
  );
}

/** The types the listed issues have, for the type filter. */
export function issueTypes(issues: readonly GithubIssue[]): string[] {
  const names = new Set<string>();
  for (const i of issues) {
    const name = issueTypeName(i);
    if (name) names.add(name);
  }
  return [...names].sort((a, b) => a.localeCompare(b));
}

/** The initiatives the listed issues belong to, by name, for the initiative filter (FR-L13). */
export function issueInitiatives(issues: readonly GithubIssue[]): { id: string; name: string }[] {
  const byId = new Map<string, string>();
  for (const i of issues) {
    const id = initiativeKey(i);
    if (id && i.initiative) byId.set(id, i.initiative);
  }
  return [...byId]
    .map(([id, name]) => ({ id, name }))
    .sort(
      (a, b) =>
        a.name.localeCompare(b.name, undefined, { numeric: true }) || a.id.localeCompare(b.id),
    );
}

/** Blocked while any blocker is listed (the server lists only open ones); the tracker's keys. */
export function blockedBy(issue: GithubIssue): string[] {
  return issue.blockedBy ?? [];
}

/**
 * Where an issue sits in its project, for the session header: `part of CDEN-10 · Cycle 2`.
 * Null when the tracker has neither (GitHub), so the header reads as before.
 */
export function lifecycleContext(
  issue: Pick<GithubIssue, "parentKey" | "phase"> | null | undefined,
): string | null {
  if (!issue) return null;
  const parts = [
    issue.parentKey ? `part of ${issue.parentKey}` : null,
    issue.phase ? issue.phase.name : null,
  ].filter((p): p is string => p !== null);
  return parts.length > 0 ? parts.join(" · ") : null;
}
