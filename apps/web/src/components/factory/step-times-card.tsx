import type {
  FactoryPipelineStepTimes,
  FactoryStepTime,
  StepTimeRange,
  WorkType,
} from "@codeden/contracts";
import { Timer } from "lucide-react";
import { type ReactNode, useState } from "react";
import { Segmented } from "@/components/automations/form-bits";
import { Skeleton } from "@/components/ui/skeleton";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { useFactoryStepTimes } from "@/lib/factory";
import { cn } from "@/lib/utils";
import { TYPE_LABEL } from "./meta";
import {
  barPercent,
  durationsTitle,
  stepDuration,
  TIME_STEP_HELP,
  timeStepLabel,
} from "./step-times";

const PIPELINES: Array<{ id: WorkType; label: string }> = [
  { id: "bug", label: "Bug" },
  { id: "feature", label: "Feature" },
  { id: "docs", label: "Docs" },
];

const RANGES: Array<{ id: StepTimeRange; label: string }> = [
  { id: "7d", label: "7 days" },
  { id: "30d", label: "30 days" },
  { id: "all", label: "All time" },
];

type Measure = "elapsed" | "agent";

const MEASURES: Array<{ id: Measure; label: string }> = [
  { id: "elapsed", label: "Elapsed" },
  { id: "agent", label: "Agent time" },
];

const RANGE_TEXT: Record<StepTimeRange, string> = {
  "7d": "in the last 7 days",
  "30d": "in the last 30 days",
  all: "yet",
};

/**
 * Time per step (§10.1): where the factory's time goes in each pipeline, from waiting for an
 * agent to the merge, as elapsed time and as the time its agents were working. Fetched only while
 * open, like the scorecard beside it.
 */
export function StepTimesCard({ projectId }: { projectId: string }) {
  const [open, setOpen] = useState(false);
  const [type, setType] = useState<WorkType>("bug");
  const [range, setRange] = useState<StepTimeRange>("30d");
  const [measure, setMeasure] = useState<Measure>("elapsed");
  const { data, error } = useFactoryStepTimes(projectId, range, open);
  const pipeline = data?.pipelines.find((p) => p.type === type);

  return (
    <details
      className="group rounded-lg border border-border bg-surface text-2xs"
      data-testid="factory-step-times"
      onToggle={(e) => setOpen(e.currentTarget.open)}
    >
      <summary className="flex cursor-pointer items-center gap-2 px-3 py-1.5 font-medium text-muted-foreground">
        <Timer className="size-3.5" aria-hidden />
        Time per step
        <span className="min-w-0 truncate font-normal text-muted-foreground/80">
          · where the time goes in each pipeline, from waiting for an agent to the merge
        </span>
      </summary>
      {open && (
        <div className="space-y-2 border-t border-border p-2">
          <div className="flex flex-wrap items-center gap-2">
            <Segmented label="Pipeline" value={type} options={PIPELINES} onChange={setType} />
            <Segmented label="Range" value={range} options={RANGES} onChange={setRange} />
            <Segmented label="Time" value={measure} options={MEASURES} onChange={setMeasure} />
          </div>
          {error ? (
            <p className="py-4 text-center text-3xs text-status-failed">
              Couldn't load the time per step: {error.message}
            </p>
          ) : !data || data.range !== range || !pipeline ? (
            <Skeleton className="h-24 w-full rounded-md" />
          ) : pipeline.items === 0 ? (
            <p className="py-4 text-center text-3xs text-muted-foreground/70">
              No {TYPE_LABEL[type].toLowerCase()} work {RANGE_TEXT[range]}.
            </p>
          ) : (
            <StepTimesTable pipeline={pipeline} measure={measure} />
          )}
          <p className="px-1 text-3xs text-muted-foreground/80">
            Elapsed is the time from entering a step to leaving it; agent time is the time the
            item's agents were working during it. Each item counts once per step, however often it
            came back. Time before the range isn't counted, and a step still under way counts until
            now. Items from before the factory had pipelines aren't counted.
          </p>
        </div>
      )}
    </details>
  );
}

function StepTimesTable({
  pipeline,
  measure,
}: {
  pipeline: FactoryPipelineStepTimes;
  measure: Measure;
}) {
  const max = Math.max(0, ...pipeline.steps.map((s) => s.elapsed.totalMs));
  const name = measure === "elapsed" ? "Elapsed" : "Agent time";
  return (
    <Table className="text-xs" data-testid="factory-step-times-table">
      <TableHeader>
        <TableRow className="hover:bg-transparent">
          <TableHead className="h-8 text-2xs">Step</TableHead>
          <TableHead className="h-8 w-[30%] text-2xs">
            <Legend />
          </TableHead>
          <TableHead className="h-8 text-right text-2xs" title="Items that spent time in the step">
            Items
          </TableHead>
          <TableHead className="h-8 text-right text-2xs" title={`${name}, all items together`}>
            Total
          </TableHead>
          <TableHead className="h-8 text-right text-2xs" title={`${name} per item`}>
            Average
          </TableHead>
          <TableHead className="h-8 text-right text-2xs" title={`${name} of the middle item`}>
            Median
          </TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {pipeline.steps.map((s) => (
          <StepRow key={s.step} step={s} type={pipeline.type} measure={measure} max={max} />
        ))}
      </TableBody>
    </Table>
  );
}

function StepRow(props: { step: FactoryStepTime; type: WorkType; measure: Measure; max: number }) {
  const { step: s, type, measure, max } = props;
  const shown = measure === "elapsed" ? s.elapsed : s.agent;
  const none = s.items === 0;
  const title = none
    ? "No item spent time in this step in the range"
    : `${durationsTitle("Elapsed", s.elapsed)}\n${durationsTitle("Agent time", s.agent)}`;
  return (
    <TableRow data-testid="factory-step-time-row" data-step={s.step}>
      <TableCell className="py-1.5" title={TIME_STEP_HELP[s.step]}>
        <span className={cn("font-medium", none && "text-muted-foreground")}>
          {timeStepLabel(s.step, type)}
        </span>
      </TableCell>
      <TableCell className="py-1.5" title={title}>
        <Bar
          elapsed={barPercent(s.elapsed.totalMs, max)}
          agent={barPercent(Math.min(s.agent.totalMs, s.elapsed.totalMs), max)}
        />
      </TableCell>
      <Num title={s.current > 0 ? `${s.current} in this step now` : undefined}>
        {s.items}
        {s.current > 0 && (
          <span className="text-2xs text-muted-foreground"> · {s.current} now</span>
        )}
      </Num>
      <Num>{none ? "—" : stepDuration(shown.totalMs)}</Num>
      <Num>{stepDuration(shown.averageMs)}</Num>
      <Num>{stepDuration(shown.medianMs)}</Num>
    </TableRow>
  );
}

/** A step's total elapsed time against the longest step's, with the agents' share inside it. */
export function Bar({ elapsed, agent }: { elapsed: number; agent: number }) {
  return (
    <div className="relative h-2 w-full overflow-hidden rounded-full bg-muted/60" aria-hidden>
      <div
        className="absolute inset-y-0 left-0 rounded-full bg-status-running/35"
        style={{ width: `${elapsed}%` }}
      />
      <div
        className="absolute inset-y-0 left-0 rounded-full bg-status-running"
        style={{ width: `${agent}%` }}
      />
    </div>
  );
}

function Legend() {
  return (
    <span className="flex items-center gap-3 font-normal text-muted-foreground">
      <span className="flex items-center gap-1">
        <span className="size-2 rounded-full bg-status-running/35" /> Elapsed
      </span>
      <span className="flex items-center gap-1">
        <span className="size-2 rounded-full bg-status-running" /> Agent working
      </span>
    </span>
  );
}

function Num(props: { children: ReactNode; title?: string }) {
  return (
    <TableCell className="py-1.5 text-right whitespace-nowrap tabular-nums" title={props.title}>
      {props.children}
    </TableCell>
  );
}
