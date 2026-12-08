import type { WorkType } from "@codeden/contracts";
import { useFactoryItemStepTimes } from "@/lib/factory";
import { barPercent, stepDuration, TIME_STEP_HELP, timeStepLabel } from "./step-times";
import { Bar } from "./step-times-card";

/**
 * Where one item's time went (§10.1): each step it went through, with its elapsed time and the
 * time its agents were working, on the item page beside its cost.
 */
export function ItemStepTimes(props: { projectId: string; itemId: string; type: WorkType | null }) {
  const { data } = useFactoryItemStepTimes(props.projectId, props.itemId);
  if (!data || data.steps.length === 0) return null;
  const max = Math.max(0, ...data.steps.map((s) => s.elapsedMs));
  return (
    <div className="space-y-1.5 border-t border-border pt-3" data-testid="item-step-times">
      <p className="text-xs text-muted-foreground">Time per step</p>
      {data.steps.map((s) => (
        <div
          key={s.step}
          className="space-y-0.5 text-2xs"
          title={`${TIME_STEP_HELP[s.step]}${s.visits > 1 ? ` Entered ${s.visits} times.` : ""}`}
        >
          <div className="flex items-baseline justify-between gap-2">
            <span className="min-w-0 truncate">
              {timeStepLabel(s.step, props.type)}
              {s.current && <span className="text-muted-foreground"> · now</span>}
            </span>
            <span className="shrink-0 tabular-nums">
              {stepDuration(s.elapsedMs)}
              <span className="text-muted-foreground"> · agent {stepDuration(s.agentMs)}</span>
            </span>
          </div>
          <Bar
            elapsed={barPercent(s.elapsedMs, max)}
            agent={barPercent(Math.min(s.agentMs, s.elapsedMs), max)}
          />
        </div>
      ))}
    </div>
  );
}
