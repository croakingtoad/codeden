import type { GithubIssue } from "@codeden/contracts";
import { CalendarRange, Flag, ListChecks, ListTree, OctagonAlert } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { ListBox } from "@/components/github/list-bits";
import { IssueRow } from "@/components/project/project-issue-row";
import {
  blockedBy,
  buildIssueTree,
  flattenTree,
  type IssueTreeFilter,
  issueInitiatives,
  issuePhases,
  issueTypeName,
  issueTypes,
  NO_CYCLE,
  NO_INITIATIVE,
} from "@/lib/issue-tree";
import { cn } from "@/lib/utils";

const CHIP =
  "inline-flex h-[18px] shrink-0 items-center gap-1 rounded-full border px-1.5 text-3xs whitespace-nowrap";
const SELECT =
  "h-7 rounded-md border border-border bg-card/50 px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

const NO_FILTER: IssueTreeFilter = { phaseId: null, type: null, initiative: null };

/**
 * An issue's initiative (FR-L13), a reporting group across the tracker's projects. Nothing when
 * the issue has none; only shown for trackers with initiatives (`capabilities.initiatives`).
 */
export function InitiativeBadge({ issue }: { issue: GithubIssue }) {
  if (!issue.initiative) return null;
  return (
    <span
      className={cn(CHIP, "max-w-48 border-chart-4/40 bg-chart-4/10 text-chart-4")}
      title={`Initiative: ${issue.initiative}`}
      data-testid="issue-initiative-badge"
    >
      <Flag className="size-2.5 shrink-0" />
      <span className="truncate">{issue.initiative}</span>
    </span>
  );
}

/**
 * The cycle, blocker, children and checklist badges of one issue in the tree, and its initiative
 * when the tracker has initiatives.
 */
export function LifecycleBadges({
  issue,
  initiatives = false,
}: {
  issue: GithubIssue;
  initiatives?: boolean;
}) {
  const blockers = blockedBy(issue);
  const children = issue.childCount ?? 0;
  const closedChildren = children - (issue.openChildCount ?? 0);
  return (
    <span className="flex shrink-0 items-center gap-1">
      {blockers.length > 0 && (
        <span
          className={cn(CHIP, "border-status-failed/40 bg-status-failed/10 text-status-failed")}
          title={`Blocked by ${blockers.join(", ")}`}
          data-testid="issue-blocked-badge"
        >
          <OctagonAlert className="size-2.5" />
          Blocked by {blockers.join(", ")}
        </span>
      )}
      {children > 0 && (
        <span
          className={cn(CHIP, "border-border font-mono tabular-nums text-muted-foreground")}
          title={`${closedChildren} of ${children} sub-issues closed`}
          data-testid="issue-children-badge"
        >
          <ListTree className="size-2.5" />
          {closedChildren}/{children}
        </span>
      )}
      {issue.checklist && issue.checklist.total > 0 && (
        <span
          className={cn(CHIP, "border-border font-mono tabular-nums text-muted-foreground")}
          title={`Checklist: ${issue.checklist.done} of ${issue.checklist.total} done`}
          data-testid="issue-checklist-badge"
        >
          <ListChecks className="size-2.5" />
          {issue.checklist.done}/{issue.checklist.total}
        </span>
      )}
      {issue.phase && (
        <span
          className={cn(CHIP, "border-chart-2/40 bg-chart-2/10 text-chart-2")}
          title={`Cycle: ${issue.phase.name}`}
          data-testid="issue-cycle-badge"
        >
          <CalendarRange className="size-2.5" />
          {issue.phase.name}
        </span>
      )}
      {initiatives && <InitiativeBadge issue={issue} />}
    </span>
  );
}

/**
 * The Issues tab for a tracker with a hierarchy (FR-U3): epic → stories → subtasks, each with
 * its cycle and blockers, filtered by cycle and by type. With `initiatives` (the tracker's
 * `capabilities.initiatives`, FR-L13) each issue also shows its initiative and the tree filters by
 * initiative; without it (GitHub, NFR-3) neither is there. A parent that doesn't match a filter
 * stays (dimmed) above its matching children so they keep their place.
 */
export function IssueTree({
  issues,
  initiatives = false,
}: {
  issues: readonly GithubIssue[];
  initiatives?: boolean;
}) {
  const [picked, setFilter] = useState<IssueTreeFilter>(NO_FILTER);
  // The initiative filter only applies where the tracker has initiatives.
  const filter = useMemo(
    () => (initiatives ? picked : { ...picked, initiative: null }),
    [picked, initiatives],
  );
  const phases = useMemo(() => issuePhases(issues), [issues]);
  const initiativeOptions = useMemo(
    () => (initiatives ? issueInitiatives(issues) : []),
    [issues, initiatives],
  );
  const types = useMemo(() => issueTypes(issues), [issues]);
  const rows = useMemo(() => flattenTree(buildIssueTree(issues, filter)), [issues, filter]);
  const cycleId = useId();
  const typeId = useId();
  const initiativeId = useId();
  const filtered = filter.phaseId !== null || filter.type !== null || filter.initiative != null;
  const noCycle = issues.some((i) => !i.phase);
  const noInitiative = issues.some((i) => !i.initiative);

  return (
    <div className="space-y-2" data-testid="project-issue-tree">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <label htmlFor={cycleId} className="text-3xs text-muted-foreground">
          Cycle
        </label>
        <select
          id={cycleId}
          className={SELECT}
          value={filter.phaseId ?? ""}
          onChange={(e) => setFilter((f) => ({ ...f, phaseId: e.target.value || null }))}
        >
          <option value="">All cycles</option>
          {phases.map((p) => (
            <option key={p.id} value={p.id}>
              {p.name}
            </option>
          ))}
          {noCycle && <option value={NO_CYCLE}>No cycle</option>}
        </select>
        <label htmlFor={typeId} className="ml-1 text-3xs text-muted-foreground">
          Type
        </label>
        <select
          id={typeId}
          className={SELECT}
          value={filter.type ?? ""}
          onChange={(e) => setFilter((f) => ({ ...f, type: e.target.value || null }))}
        >
          <option value="">All types</option>
          {types.map((t) => (
            <option key={t} value={t}>
              {t}
            </option>
          ))}
        </select>
        {initiatives && initiativeOptions.length > 0 && (
          <>
            <label htmlFor={initiativeId} className="ml-1 text-3xs text-muted-foreground">
              Initiative
            </label>
            <select
              id={initiativeId}
              className={cn(SELECT, "max-w-56")}
              value={filter.initiative ?? ""}
              onChange={(e) => setFilter((f) => ({ ...f, initiative: e.target.value || null }))}
            >
              <option value="">All initiatives</option>
              {initiativeOptions.map((i) => (
                <option key={i.id} value={i.id}>
                  {i.name}
                </option>
              ))}
              {noInitiative && <option value={NO_INITIATIVE}>No initiative</option>}
            </select>
          </>
        )}
        {filtered && (
          <button
            type="button"
            className="text-3xs text-muted-foreground hover:text-foreground hover:underline"
            onClick={() => setFilter(NO_FILTER)}
          >
            Clear filters
          </button>
        )}
      </div>
      <ListBox empty={filtered ? "No issues match these filters." : "No issues."}>
        {rows.map(({ issue, depth, match }) => {
          const type = issueTypeName(issue);
          return (
            <IssueRow
              key={issue.key}
              issue={issue}
              depth={depth}
              dim={!match}
              meta={type ? <span className="font-medium text-foreground/70">{type} ·</span> : null}
              badges={<LifecycleBadges issue={issue} initiatives={initiatives} />}
            />
          );
        })}
      </ListBox>
    </div>
  );
}
