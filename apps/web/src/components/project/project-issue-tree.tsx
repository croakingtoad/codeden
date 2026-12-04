import type { GithubIssue } from "@codeden/contracts";
import { CalendarRange, ListChecks, ListTree, OctagonAlert } from "lucide-react";
import { useId, useMemo, useState } from "react";
import { ListBox } from "@/components/github/list-bits";
import { IssueRow } from "@/components/project/project-issue-row";
import {
  blockedBy,
  buildIssueTree,
  flattenTree,
  type IssueTreeFilter,
  issuePhases,
  issueTypeName,
  issueTypes,
  NO_CYCLE,
} from "@/lib/issue-tree";
import { cn } from "@/lib/utils";

const CHIP =
  "inline-flex h-[18px] shrink-0 items-center gap-1 rounded-full border px-1.5 text-3xs whitespace-nowrap";
const SELECT =
  "h-7 rounded-md border border-border bg-card/50 px-2 text-xs text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring";

/** The cycle, blocker, children and checklist badges of one issue in the tree. */
export function LifecycleBadges({ issue }: { issue: GithubIssue }) {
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
    </span>
  );
}

/**
 * The Issues tab for a tracker with a hierarchy (FR-U3): epic → stories → subtasks, each with
 * its cycle and blockers, filtered by cycle and by type. A parent that doesn't match a filter
 * stays (dimmed) above its matching children so they keep their place.
 */
export function IssueTree({ issues }: { issues: readonly GithubIssue[] }) {
  const [filter, setFilter] = useState<IssueTreeFilter>({ phaseId: null, type: null });
  const phases = useMemo(() => issuePhases(issues), [issues]);
  const types = useMemo(() => issueTypes(issues), [issues]);
  const rows = useMemo(() => flattenTree(buildIssueTree(issues, filter)), [issues, filter]);
  const cycleId = useId();
  const typeId = useId();
  const filtered = filter.phaseId !== null || filter.type !== null;
  const noCycle = issues.some((i) => !i.phase);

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
        {filtered && (
          <button
            type="button"
            className="text-3xs text-muted-foreground hover:text-foreground hover:underline"
            onClick={() => setFilter({ phaseId: null, type: null })}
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
              badges={<LifecycleBadges issue={issue} />}
            />
          );
        })}
      </ListBox>
    </div>
  );
}
