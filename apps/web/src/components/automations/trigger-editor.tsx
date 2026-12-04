import type { AutomationEventName, AutomationTrigger } from "@codeden/contracts";
import { CalendarClock, Hand, Zap } from "lucide-react";
import { useId } from "react";
import { Input } from "@/components/ui/input";
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { cn } from "@/lib/utils";
import {
  type AuthorsBare,
  authorsHelp,
  authorsPlaceholder,
  invalidAuthors,
} from "./authors-filter";
import { Field } from "./form-bits";
import {
  type EventAvailability,
  eventAvailability,
  type LifecycleCapabilities,
  UNAVAILABLE_NOTE,
  WHERE_SUPPORTED_NOTE,
} from "./lifecycle-triggers";
import { EVENT_LABEL, filtersFor } from "./meta";
import { SchedulePicker } from "./schedule-picker";

type EventTrigger = Extract<AutomationTrigger, { type: "event" }>;
type Filter = NonNullable<EventTrigger["filter"]>;

const list = (v: string[] | undefined) => (v ?? []).join(", ");
const parseList = (s: string) =>
  s
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean);

/**
 * An event trigger switched to `event`, keeping only the filters that event offers: a filter it
 * doesn't show could neither be seen nor fixed, yet would still hold the automation back
 * (CDEN-149).
 */
function withEvent(trigger: EventTrigger, event: AutomationEventName): EventTrigger {
  const offered = filtersFor(event);
  const kept = Object.fromEntries(
    Object.entries(trigger.filter ?? {}).filter(([key]) => offered.includes(key as keyof Filter)),
  ) as Filter;
  return { type: "event", event, ...(Object.keys(kept).length ? { filter: kept } : {}) };
}

const FILTER_HELP: Record<keyof Filter, string> = {
  labels: "Only when the issue or PR has one of these labels.",
  branches: "Only for PRs into or from these branches.",
  authors: "Only for these GitHub users.",
};

const eventText = (e: AutomationEventName) =>
  `When ${EVENT_LABEL[e].charAt(0).toLowerCase()}${EVENT_LABEL[e].slice(1)}`;

/** The note under the event a trigger reacts to, when it isn't available everywhere. */
function EventNote({ availability }: { availability: EventAvailability }) {
  if (availability === "unavailable")
    return (
      <p className="text-3xs text-status-waiting" data-testid="event-unavailable">
        {UNAVAILABLE_NOTE}
      </p>
    );
  if (availability === "where_supported")
    return (
      <p className="text-3xs text-muted-foreground" data-testid="event-where-supported">
        {WHERE_SUPPORTED_NOTE}
      </p>
    );
  return null;
}

function EventFields({
  trigger,
  onChange,
  disabled,
  authorsBare,
  target,
  lifecycle,
}: {
  trigger: EventTrigger;
  onChange: (t: AutomationTrigger) => void;
  disabled?: boolean;
  authorsBare: AuthorsBare;
  target: "project" | "all_projects";
  lifecycle: LifecycleCapabilities;
}) {
  const id = useId();
  const setFilter = (key: keyof Filter, value: string) => {
    const next: Filter = { ...trigger.filter, [key]: parseList(value) };
    if (next[key]?.length === 0) delete next[key];
    onChange({ ...trigger, filter: Object.keys(next).length ? next : undefined });
  };
  // Lifecycle events are offered only where they can fire (FR-S2, NFR-3): not at all on a
  // project whose tracker never derives them, and in a group of their own, under a note, for an
  // automation that runs in all projects.
  const events = Object.keys(EVENT_LABEL) as AutomationEventName[];
  const availability = (e: AutomationEventName) => eventAvailability(e, target, lifecycle);
  const everywhere = events.filter((e) => availability(e) === "available");
  const whereSupported = events.filter((e) => availability(e) === "where_supported");
  const current = availability(trigger.event);
  return (
    <div className="space-y-3">
      <Field label="When">
        <Select
          value={trigger.event}
          disabled={disabled}
          onValueChange={(event) => onChange(withEvent(trigger, event as AutomationEventName))}
        >
          <SelectTrigger className="w-80" aria-label="Event">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {everywhere.map((e) => (
              <SelectItem key={e} value={e}>
                {eventText(e)}
              </SelectItem>
            ))}
            {current === "unavailable" && (
              // A saved trigger stays visible, but can't be picked again.
              <SelectItem value={trigger.event} disabled>
                {eventText(trigger.event)} (not available here)
              </SelectItem>
            )}
            {whereSupported.length > 0 && (
              <>
                <SelectSeparator />
                <SelectGroup>
                  <SelectLabel className="max-w-80 whitespace-normal text-3xs">
                    {WHERE_SUPPORTED_NOTE}
                  </SelectLabel>
                  {whereSupported.map((e) => (
                    <SelectItem key={e} value={e}>
                      {eventText(e)}
                    </SelectItem>
                  ))}
                </SelectGroup>
              </>
            )}
          </SelectContent>
        </Select>
        <EventNote availability={current} />
      </Field>
      {filtersFor(trigger.event).map((key) => {
        const authors = key === "authors";
        const bad = authors ? invalidAuthors(trigger.filter?.authors ?? [], authorsBare) : [];
        return (
          <Field
            key={key}
            label={`Filter: ${key}`}
            htmlFor={`${id}-${key}`}
            help={authors ? authorsHelp(authorsBare, trigger.event) : FILTER_HELP[key]}
          >
            <Input
              id={`${id}-${key}`}
              defaultValue={list(trigger.filter?.[key])}
              disabled={disabled}
              placeholder={
                authors ? authorsPlaceholder(authorsBare, trigger.event) : "Any (comma-separated)"
              }
              aria-invalid={bad.length > 0}
              aria-describedby={bad.length > 0 ? `${id}-${key}-error` : undefined}
              onBlur={(e) => setFilter(key, e.target.value)}
              className="text-[13px]"
            />
            {bad.length > 0 && (
              <p
                id={`${id}-${key}-error`}
                role="alert"
                className="text-3xs text-status-failed"
                data-testid="authors-filter-error"
              >
                Not a login: {bad.join(", ")}. Write octocat, github:octocat or itsaplan:qwenny.
              </p>
            )}
          </Field>
        );
      })}
    </div>
  );
}

const KINDS: {
  id: AutomationTrigger["type"];
  label: string;
  help: string;
  icon: typeof CalendarClock;
}[] = [
  {
    id: "cron",
    label: "On a schedule",
    help: "Every few minutes, daily, weekly…",
    icon: CalendarClock,
  },
  { id: "event", label: "When something happens", help: "A PR, an issue or a session", icon: Zap },
  { id: "manual", label: "Only when I run it", help: "Run now, or the PM runs it", icon: Hand },
];

/**
 * When an automation runs (§10): on a schedule (human choices, a plain-English summary and the
 * next runs), when something happens (an event, in plain words), or only when run by hand.
 */
export function TriggerEditor({
  trigger,
  onChange,
  disabled,
  projectTimezone,
  allowCron = true,
  authorsBare = "github",
  target,
  lifecycle,
}: {
  trigger: AutomationTrigger;
  onChange: (t: AutomationTrigger) => void;
  disabled?: boolean;
  projectTimezone: string;
  /** Where a bare entry of the authors filter is a login (the project's tracker). */
  authorsBare?: AuthorsBare;
  /** Whether the automation runs in its project or in all projects. */
  target: "project" | "all_projects";
  /** What the project's tracker supports: which lifecycle events it can fire. */
  lifecycle: LifecycleCapabilities;
  /** Triage runs on issue events only. */
  allowCron?: boolean;
}) {
  const switchTo = (type: AutomationTrigger["type"]) => {
    if (type === trigger.type) return;
    if (type === "cron") onChange({ type: "cron", expression: "0 9 * * 1-5" });
    else if (type === "event") onChange({ type: "event", event: "pr.checks_failed" });
    else onChange({ type: "manual" });
  };
  return (
    <div className="space-y-4">
      <fieldset className="grid gap-2 sm:grid-cols-3" aria-label="When it runs">
        {KINDS.filter((k) => allowCron || k.id !== "cron").map((k) => (
          <button
            key={k.id}
            type="button"
            aria-pressed={trigger.type === k.id}
            disabled={disabled}
            onClick={() => switchTo(k.id)}
            className={cn(
              "flex items-start gap-2.5 rounded-lg border border-border bg-surface px-3 py-2.5 text-left transition-colors hover:border-primary/40 disabled:pointer-events-none disabled:opacity-60",
              trigger.type === k.id && "border-primary/60 bg-primary/[0.06] ring-1 ring-primary/30",
            )}
          >
            <k.icon
              className={cn(
                "mt-0.5 size-4 shrink-0 text-muted-foreground",
                trigger.type === k.id && "text-primary",
              )}
            />
            <span className="min-w-0">
              <span className="block text-[13px] font-medium">{k.label}</span>
              <span className="block text-3xs text-muted-foreground">{k.help}</span>
            </span>
          </button>
        ))}
      </fieldset>
      {trigger.type === "cron" && (
        <SchedulePicker
          trigger={trigger}
          onChange={onChange}
          disabled={disabled}
          projectTimezone={projectTimezone}
        />
      )}
      {trigger.type === "event" && (
        <EventFields
          trigger={trigger}
          onChange={onChange}
          disabled={disabled}
          authorsBare={authorsBare}
          target={target}
          lifecycle={lifecycle}
        />
      )}
      {trigger.type === "manual" && (
        <p className="text-2xs text-muted-foreground">
          Runs only when you press Run now, or when the PM runs it.
        </p>
      )}
    </div>
  );
}
