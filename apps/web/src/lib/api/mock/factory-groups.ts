import type {
  FactoryGroupRef,
  FactoryGroupStats,
  FactoryWorkItem,
  ScorecardGroupBy,
} from "@codeden/contracts";

/**
 * `?mock-epics` (dev only): the demo factory's items sit in epics, cycles and initiatives of a
 * nesting tracker, as an itsaplan project's would (FR-F8, FR-L13), so the board's swimlanes, the
 * cards' parent keys and the scorecard's groups can be seen without a server. The mock's tracker
 * capabilities then report initiatives too (`mockProjectTrackerApi`). Off by default: the demo factory is a GitHub
 * project, whose items have none of these (NFR-3), and the mock's tests read as before.
 */

export function epicsDemoOn(): boolean {
  return typeof window !== "undefined" && /[?&]mock-epics\b/.test(window.location.search);
}

const EPICS: FactoryGroupRef[] = [
  { id: "HRTH-12", name: "Checkout redesign" },
  { id: "HRTH-30", name: "Search and filters" },
];

const CYCLES: FactoryGroupRef[] = [
  { id: "c7", name: "Cycle 7" },
  { id: "c8", name: "Cycle 8" },
];

/** An initiative's `id` and `name` are both its name, as the server reads it (FR-L13). */
const INITIATIVES: FactoryGroupRef[] = [
  { id: "Faster checkout", name: "Faster checkout" },
  { id: "Self-serve discovery", name: "Self-serve discovery" },
];

function seed(id: string): number {
  let n = 0;
  for (const ch of id) n = (n * 31 + ch.charCodeAt(0)) >>> 0;
  return n;
}

/**
 * The item with its parent key, epic, cycle and initiative, as the server reads them from the
 * tracker: about two in three in an epic, most in a cycle, the rest in neither; an epic's items
 * share its initiative, and about half the items without an epic have one of their own. About half the queued items of
 * an epic are held back by an open blocker, as the lifecycle scheduler would.
 */
export function withPlace(w: FactoryWorkItem): FactoryWorkItem {
  const n = seed(w.id);
  const epic = n % 3 === 2 ? undefined : EPICS[n % 2];
  const cycle = n % 5 === 4 ? undefined : CYCLES[(n >> 3) % 2];
  const initiative = epic
    ? INITIATIVES[EPICS.indexOf(epic)]
    : (n >> 4) % 2 === 0
      ? INITIATIVES[(n >> 5) % 2]
      : undefined;
  const blocked = epic && w.step === "queued" && !w.ineligible?.length && n % 2 === 0;
  return {
    ...w,
    ...(epic ? { parentKey: epic.id, epic } : {}),
    ...(cycle ? { cycle } : {}),
    ...(initiative ? { initiative } : {}),
    ...(blocked
      ? { ineligible: [{ code: "blocked", text: "waiting on HRTH-41", keys: ["HRTH-41"] }] }
      : {}),
  };
}

const NOT_COUNTED: readonly FactoryWorkItem["stage"][] = ["ignored", "rejected", "split"];

/**
 * The work per epic, cycle or initiative over the given items, counted as the server's `groupStats` does:
 * named groups by name, then the items with none; empty when no item has a group of that kind.
 */
export function demoGroups(items: FactoryWorkItem[], by: ScorecardGroupBy): FactoryGroupStats[] {
  const groups = new Map<string | null, FactoryGroupStats>();
  const seen = new Set<string>();
  for (const w of items) {
    if (seen.has(w.id) || NOT_COUNTED.includes(w.stage)) continue;
    seen.add(w.id);
    const group = w[by] ?? null;
    const key = group?.id ?? null;
    const stats = groups.get(key) ?? {
      group,
      done: 0,
      total: 0,
      prsMerged: 0,
      spendUsd: 0,
      blocked: 0,
    };
    groups.set(key, stats);
    stats.total++;
    if (w.stage === "merged") stats.done++;
    if (w.mergedAt !== null) stats.prsMerged++;
    stats.spendUsd += w.cost?.usd ?? 0;
    if (w.ineligible?.some((r) => r.code === "blocked")) stats.blocked++;
  }
  const none = groups.get(null);
  groups.delete(null);
  if (groups.size === 0) return [];
  const label = (s: FactoryGroupStats) => `${s.group?.name ?? ""}\u0000${s.group?.id ?? ""}`;
  const named = [...groups.values()].sort((a, b) =>
    label(a).localeCompare(label(b), "en", { numeric: true }),
  );
  return [...named, ...(none ? [none] : [])].map((s) => ({
    ...s,
    spendUsd: Math.round(s.spendUsd * 10_000) / 10_000,
  }));
}
