import type { FactoryGroupStats, ScorecardGroupBy } from "@codeden/contracts";
import { useState } from "react";
import { Segmented } from "@/components/automations/form-bits";
import { useTrackerCapabilities } from "@/components/automations/lifecycle-triggers";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { money } from "@/components/usage/format";
import { useFactoryScorecardGroups } from "@/lib/factory";
import { cn } from "@/lib/utils";
import { doneShare, groupLabel, hasGroups } from "./scorecard";

const BY_LABEL: Record<ScorecardGroupBy, string> = {
  epic: "Epic",
  cycle: "Cycle",
  initiative: "Initiative",
};

/**
 * The scorecard's work per epic and per cycle (FR-F8), and per initiative on a tracker with
 * initiatives (`capabilities.initiatives`, FR-L13): done of total, PRs merged, spend and blocked
 * items. Offers only the groupings the tracker has; on GitHub projects, which have none, nothing
 * is drawn (NFR-3). Fetched only while the scorecard is open. The figures count this project's
 * items only.
 */
export function ScorecardGroups({ projectId, open }: { projectId: string; open: boolean }) {
  const withInitiatives = useTrackerCapabilities(projectId).capabilities?.initiatives === true;
  const epics = useFactoryScorecardGroups(projectId, "epic", open);
  const cycles = useFactoryScorecardGroups(projectId, "cycle", open);
  const initiatives = useFactoryScorecardGroups(projectId, "initiative", open && withInitiatives);
  const data: Record<ScorecardGroupBy, FactoryGroupStats[] | undefined> = {
    epic: epics.data,
    cycle: cycles.data,
    initiative: withInitiatives ? initiatives.data : undefined,
  };
  const offered = (
    [
      ["epic", data.epic],
      ["cycle", data.cycle],
      ["initiative", data.initiative],
    ] as const
  )
    .filter(([, groups]) => hasGroups(groups))
    .map(([by]): ScorecardGroupBy => by);
  const [picked, setPicked] = useState<ScorecardGroupBy>("epic");
  if (offered.length === 0) return null;
  const by = offered.includes(picked) ? picked : (offered[0] as ScorecardGroupBy);
  const groups = data[by] ?? [];
  return (
    <section className="space-y-1.5 pt-1" data-testid="factory-scorecard-groups" data-by={by}>
      <div className="flex flex-wrap items-center gap-2">
        <h3 className="px-1 text-2xs font-medium text-muted-foreground">
          By {BY_LABEL[by].toLowerCase()}
          <span className="font-normal text-muted-foreground/80"> · all the factory's work</span>
        </h3>
        {offered.length > 1 && (
          <Segmented
            label="Work by"
            value={by}
            options={offered.map((id) => ({ id, label: BY_LABEL[id] }))}
            onChange={setPicked}
          />
        )}
      </div>
      <GroupsTable groups={groups} by={by} />
    </section>
  );
}

function GroupsTable({ groups, by }: { groups: FactoryGroupStats[]; by: ScorecardGroupBy }) {
  return (
    <Table className="text-xs" data-testid="factory-scorecard-groups-table">
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead className="h-8 text-2xs">{BY_LABEL[by]}</TableHead>
          <TableHead className="h-8 text-2xs" title="Items merged, of all the items counted">
            Done
          </TableHead>
          <TableHead className="h-8 text-right text-2xs" title="Items whose pull request merged">
            PRs merged
          </TableHead>
          <TableHead
            className="h-8 text-right text-2xs"
            title="What the items cost, all their sessions, all time"
          >
            Spend
          </TableHead>
          <TableHead
            className="h-8 text-right text-2xs"
            title="Queued items held back because an issue blocking them is open"
          >
            Blocked
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {groups.map((g) => {
          const label = groupLabel(g.group, by);
          return (
            <TableRow key={g.group?.id ?? ""} data-testid="factory-scorecard-group">
              <TableCell className="max-w-72 py-1.5">
                <span
                  className={cn("block truncate", !g.group && "text-muted-foreground")}
                  title={label}
                >
                  {label}
                </span>
              </TableCell>
              <TableCell className="py-1.5">
                <span className="flex items-center gap-2">
                  <span className="w-12 shrink-0 tabular-nums">
                    {g.done}/{g.total}
                  </span>
                  <span
                    className="h-1.5 w-16 overflow-hidden rounded-full bg-muted"
                    role="img"
                    aria-label={`${g.done} of ${g.total} done`}
                  >
                    <span
                      className="block h-full rounded-full bg-status-done"
                      style={{ width: `${Math.round(doneShare(g) * 100)}%` }}
                    />
                  </span>
                </span>
              </TableCell>
              <TableCell className="py-1.5 text-right tabular-nums">{g.prsMerged}</TableCell>
              <TableCell className="py-1.5 text-right font-mono tabular-nums">
                {money(g.spendUsd)}
              </TableCell>
              <TableCell
                className={cn(
                  "py-1.5 text-right tabular-nums",
                  g.blocked > 0 && "text-status-waiting",
                )}
              >
                {g.blocked}
              </TableCell>
            </TableRow>
          );
        })}
      </TableBody>
    </Table>
  );
}
