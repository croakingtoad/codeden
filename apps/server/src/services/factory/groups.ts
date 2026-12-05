import type {
  FactoryGroupRef,
  FactoryGroupStats,
  FactoryItem,
  FactoryItemCost,
  ScorecardGroupBy,
} from "@codeden/contracts";
import type { FactoryContext } from "./context";

/**
 * Where the factory's work sits in its tracker's plan (FR-F8): each item's parent (its epic,
 * FR-L2) and cycle, read from the issue projection, and the work per epic and per cycle for the
 * scorecard and the digest. Trackers without nesting or cycles (GitHub, NFR-3) give none.
 */

/** An item's place in the plan; every field absent when the tracker has no such thing. */
export interface ItemPlace {
  parentKey?: string;
  epic?: FactoryGroupRef;
  cycle?: FactoryGroupRef;
}

/** What doesn't count towards a group: work dropped, split into children, or the factory's own. */
const NOT_COUNTED: readonly FactoryItem["stage"][] = ["ignored", "rejected", "split"];

/** Looks up each item's place in the project's plan, reading each parent from the projection once. */
export function itemPlaces(
  ctx: Pick<FactoryContext, "issues">,
  projectId: string,
): (item: FactoryItem) => ItemPlace {
  const nests = ctx.issues.nestsIssues?.(projectId) ?? false;
  const titles = new Map<string, string>();
  const parentTitle = (key: string): string => {
    let title = titles.get(key);
    if (title === undefined) {
      const number = Number(/-(\d+)$/.exec(key)?.[1]);
      const parent = number > 0 ? ctx.issues.issue(projectId, number) : null;
      title = parent?.key === key ? parent.title : key;
      titles.set(key, title);
    }
    return title;
  };
  return (item) => {
    const issue = item.issue ? ctx.issues.issue(projectId, item.issue.number) : null;
    if (!issue) return {};
    const place: ItemPlace = {};
    if (nests && issue.parentKey) {
      place.parentKey = issue.parentKey;
      place.epic = { id: issue.parentKey, name: parentTitle(issue.parentKey) };
    }
    if (issue.phase) place.cycle = { id: issue.phase.id, name: issue.phase.name };
    return place;
  };
}

const round = (n: number) => Math.round(n * 10_000) / 10_000;

/**
 * The work per epic or per cycle: done/total, PRs merged, spend and blocked items, by group name,
 * then the items with none. Empty when no item has a group of that kind.
 */
export function groupStats(
  items: FactoryItem[],
  placeOf: (item: FactoryItem) => ItemPlace,
  costs: ReadonlyMap<string, FactoryItemCost>,
  by: ScorecardGroupBy,
): FactoryGroupStats[] {
  const groups = new Map<string | null, FactoryGroupStats>();
  for (const item of items) {
    if (item.source === "revert" || NOT_COUNTED.includes(item.stage)) continue;
    const group = placeOf(item)[by] ?? null;
    let stats = groups.get(group?.id ?? null);
    if (!stats) {
      stats = { group, done: 0, total: 0, prsMerged: 0, spendUsd: 0, blocked: 0 };
      groups.set(group?.id ?? null, stats);
    }
    stats.total++;
    if (item.stage === "merged") stats.done++;
    if (item.mergedAt !== null) stats.prsMerged++;
    stats.spendUsd += costs.get(item.id)?.usd ?? 0;
    if (item.ineligible?.some((r) => r.code === "blocked")) stats.blocked++;
  }
  const none = groups.get(null);
  groups.delete(null);
  if (groups.size === 0) return [];
  const label = (s: FactoryGroupStats) => `${s.group?.name ?? ""}\u0000${s.group?.id ?? ""}`;
  const named = [...groups.values()].sort((a, b) =>
    label(a).localeCompare(label(b), "en", { numeric: true }),
  );
  return [...named, ...(none ? [none] : [])].map((s) => ({ ...s, spendUsd: round(s.spendUsd) }));
}
