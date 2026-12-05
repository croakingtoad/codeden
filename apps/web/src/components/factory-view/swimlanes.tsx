import { ChevronDown, Rows3 } from "lucide-react";
import { type ReactNode, useId, useState } from "react";
import { InfoHint } from "@/components/common/info-hint";
import { cn } from "@/lib/utils";
import { LANE_LABEL, type Lane, type LaneChoice, type LaneMode } from "./lanes";
import { VIEW_STAGES, type ViewCard } from "./stages";
import { ViewCardButton } from "./view-card";

/**
 * The board's swimlane toggle (FR-F8): None | Epic | Cycle, offering only what the project's
 * items have. Not drawn when there is nothing to split by (GitHub projects, NFR-3).
 */
export function LaneToggle({ offered, lanes }: { offered: LaneMode[]; lanes: LaneChoice }) {
  if (offered.length < 2) return null;
  return (
    <div className="flex items-center justify-end gap-2" data-testid="factory-view-lanes-toggle">
      <span className="flex items-center gap-1 text-2xs text-muted-foreground">
        <Rows3 className="size-3" aria-hidden />
        Swimlanes
      </span>
      <fieldset
        aria-label="Swimlanes"
        className="flex w-fit items-center gap-0.5 rounded-md border border-border bg-muted/40 p-0.5"
      >
        {offered.map((m) => (
          <button
            key={m}
            type="button"
            aria-pressed={lanes.mode === m}
            onClick={() => lanes.set(m)}
            data-testid={`factory-view-lanes-${m}`}
            className={cn(
              "inline-flex h-6 items-center rounded-[5px] px-2 text-xs font-medium text-muted-foreground transition-colors outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring",
              lanes.mode === m && "bg-background text-foreground shadow-sm",
            )}
          >
            {LANE_LABEL[m]}
          </button>
        ))}
      </fieldset>
    </div>
  );
}

function LaneCards({
  cards,
  now,
  onOpen,
}: {
  cards: ViewCard[];
  now: number;
  onOpen: (card: ViewCard) => void;
}) {
  if (cards.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1.5">
      {cards.map((c) => (
        <li key={c.item.id}>
          <ViewCardButton card={c} now={now} onOpen={onOpen} />
        </li>
      ))}
    </ul>
  );
}

/** A lane's header: its epic, cycle or initiative, the cards in it, and a button that folds it. */
function LaneHeading({
  lane,
  open,
  onToggle,
  headingId,
}: {
  lane: Lane;
  open: boolean;
  onToggle: () => void;
  headingId: string;
}) {
  return (
    <button
      type="button"
      className="flex w-full min-w-0 items-center gap-1.5 px-2.5 py-1.5 text-left"
      aria-expanded={open}
      onClick={onToggle}
    >
      <ChevronDown
        className={cn(
          "size-3.5 shrink-0 text-muted-foreground transition-transform",
          !open && "-rotate-90",
        )}
        aria-hidden
      />
      <span
        id={headingId}
        className={cn(
          "min-w-0 truncate text-[12px] font-medium",
          lane.id === null && "text-muted-foreground",
        )}
        title={lane.label}
      >
        {lane.label}
      </span>
      <span className="shrink-0 rounded-full bg-muted px-1.5 text-[10px] leading-4 text-muted-foreground tabular-nums">
        {lane.count}
      </span>
    </button>
  );
}

/**
 * The pipeline in swimlanes (FR-F8). Wide: the six stages as columns, headed once, and one row
 * per lane. Narrow: one foldable section per lane with its non-empty stages. `intake` is drawn
 * in the Intake cell of the lane without an epic, cycle or initiative (the scout and the held issues).
 */
export function SwimlaneBoard({
  lanes,
  wide,
  now,
  onOpen,
  intake,
  intakeCount,
}: {
  lanes: Lane[];
  wide: boolean;
  now: number;
  onOpen: (card: ViewCard) => void;
  intake?: ReactNode;
  intakeCount: number;
}) {
  const [folded, setFolded] = useState<ReadonlySet<string>>(new Set());
  const keyOf = (lane: Lane) => lane.id ?? "\u0000none";
  const toggle = (lane: Lane) =>
    setFolded((f) => {
      const next = new Set(f);
      if (!next.delete(keyOf(lane))) next.add(keyOf(lane));
      return next;
    });
  const totals = VIEW_STAGES.map(
    (s) =>
      lanes.reduce((n, l) => n + l.stages[s.id].length, 0) + (s.id === "intake" ? intakeCount : 0),
  );
  if (wide)
    return (
      <div
        className="min-h-[20rem] flex-1 overflow-auto rounded-xl border border-border bg-surface/60 scroll-thin"
        data-testid="factory-view-pipeline"
        data-lanes="on"
      >
        <div className="grid grid-cols-[repeat(6,minmax(9rem,1fr))]">
          {VIEW_STAGES.map((s, i) => (
            <div
              key={s.id}
              className="sticky top-0 z-10 flex min-h-9 items-center gap-1.5 border-b border-border bg-surface px-2.5 py-1.5"
              data-testid="factory-view-stage-head"
            >
              <span className="text-[12px] leading-tight font-medium">{s.label}</span>
              <span className="rounded-full bg-muted px-1.5 text-[10px] leading-4 text-muted-foreground tabular-nums">
                {totals[i]}
              </span>
              <InfoHint label={s.label} className="ml-auto shrink-0">
                {s.hint}
              </InfoHint>
            </div>
          ))}
          {lanes.map((lane) => (
            <WideLane
              key={keyOf(lane)}
              lane={lane}
              open={!folded.has(keyOf(lane))}
              onToggle={() => toggle(lane)}
              now={now}
              onOpen={onOpen}
              intake={lane.id === null ? intake : undefined}
            />
          ))}
        </div>
      </div>
    );
  return (
    <div className="flex flex-col gap-2" data-testid="factory-view-pipeline" data-lanes="on">
      {lanes.map((lane) => (
        <NarrowLane
          key={keyOf(lane)}
          lane={lane}
          open={!folded.has(keyOf(lane))}
          onToggle={() => toggle(lane)}
          now={now}
          onOpen={onOpen}
          intake={lane.id === null ? intake : undefined}
        />
      ))}
    </div>
  );
}

interface LaneProps {
  lane: Lane;
  open: boolean;
  onToggle: () => void;
  now: number;
  onOpen: (card: ViewCard) => void;
  intake?: ReactNode;
}

function WideLane({ lane, open, onToggle, now, onOpen, intake }: LaneProps) {
  const headingId = useId();
  return (
    <section
      aria-labelledby={headingId}
      className="col-span-6 grid grid-cols-subgrid border-b border-border last:border-b-0"
      data-testid="factory-view-lane"
      data-lane={lane.id ?? ""}
    >
      <div className="sticky left-0 col-span-6 bg-muted/30">
        <LaneHeading lane={lane} open={open} onToggle={onToggle} headingId={headingId} />
      </div>
      {open &&
        VIEW_STAGES.map((s, i) => (
          <div
            key={s.id}
            className={cn("min-w-0 p-2", i > 0 && "border-l border-border/60")}
            data-stage={s.label}
          >
            <div className="flex flex-col gap-1.5">
              <LaneCards cards={lane.stages[s.id]} now={now} onOpen={onOpen} />
              {s.id === "intake" && intake}
            </div>
          </div>
        ))}
    </section>
  );
}

function NarrowLane({ lane, open, onToggle, now, onOpen, intake }: LaneProps) {
  const headingId = useId();
  return (
    <section
      aria-labelledby={headingId}
      className="rounded-xl border border-border bg-surface/60"
      data-testid="factory-view-lane"
      data-lane={lane.id ?? ""}
    >
      <LaneHeading lane={lane} open={open} onToggle={onToggle} headingId={headingId} />
      {open && (
        <div className="flex flex-col gap-2 px-2 pb-2">
          {VIEW_STAGES.map((s) => {
            const cards = lane.stages[s.id];
            const extra = s.id === "intake" ? intake : null;
            if (cards.length === 0 && !extra) return null;
            return (
              <div key={s.id} data-stage={s.label}>
                <h3 className="px-1 pb-1 text-2xs font-medium text-muted-foreground">
                  {s.label} · {cards.length}
                </h3>
                <div className="flex flex-col gap-1.5">
                  <LaneCards cards={cards} now={now} onOpen={onOpen} />
                  {extra}
                </div>
              </div>
            );
          })}
        </div>
      )}
    </section>
  );
}
