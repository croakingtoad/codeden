import type { TrackerIssueType } from "@codeden/contracts";
import { Link } from "@tanstack/react-router";
import { CheckCircle2, CircleAlert, CircleDashed, Plus, TriangleAlert, X } from "lucide-react";
import { useId } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  type AvailabilityView,
  ISSUE_TYPES,
  type ItsaplanProjectOption,
  KIND_LABELS,
  matchProject,
  type TrackerKindChoice,
  type TrackerNotice,
  type TypeOverrideRow,
} from "@/lib/project-tracker";
import { cn } from "@/lib/utils";

const SELECT =
  "h-8 w-full rounded-md border border-border bg-background px-2 text-xs disabled:opacity-60";

/** A link to Settings → Integrations → itsaplan, where the connection is made. */
export function IntegrationsLink({ children }: { children?: React.ReactNode }) {
  return (
    <Link
      to="/settings/$section"
      params={{ section: "integrations" }}
      className="underline underline-offset-2 hover:text-foreground"
    >
      {children ?? "Settings → Integrations → itsaplan"}
    </Link>
  );
}

/** One failure or unavailable state, with a title that says which kind it is. */
export function TrackerNoticeView({
  notice,
  tone = "error",
}: {
  notice: TrackerNotice;
  tone?: "error" | "warning";
}) {
  const Icon = tone === "error" ? CircleAlert : TriangleAlert;
  return (
    <div
      role="alert"
      data-error-code={notice.code}
      className={cn(
        "flex gap-2 rounded-lg border px-3 py-2 text-xs",
        tone === "error"
          ? "border-destructive/40 bg-destructive/5"
          : "border-status-waiting/40 bg-status-waiting/5",
      )}
    >
      <Icon
        className={cn(
          "mt-0.5 size-3.5 shrink-0",
          tone === "error" ? "text-destructive" : "text-status-waiting",
        )}
      />
      <div className="min-w-0">
        <div
          className={cn(
            "font-medium",
            tone === "error" ? "text-destructive" : "text-status-waiting",
          )}
        >
          {notice.title}
        </div>
        <div className="mt-0.5 text-muted-foreground">
          {notice.detail}
          {notice.link === "integrations" && (
            <>
              {" "}
              <IntegrationsLink>Open Integrations</IntegrationsLink>
            </>
          )}
        </div>
      </div>
    </div>
  );
}

/** Ready / no tracker / unavailable, for the saved tracker. */
export function AvailabilityBadge({ view }: { view: AvailabilityView | null }) {
  const Icon = !view
    ? CircleDashed
    : view.tone === "ok"
      ? CheckCircle2
      : view.tone === "warning"
        ? CircleAlert
        : CircleDashed;
  return (
    <span
      data-testid="tracker-availability"
      className={cn(
        "inline-flex items-center gap-1 text-xs",
        view?.tone === "ok" && "text-status-done",
        view?.tone === "warning" && "text-status-waiting",
        (!view || view.tone === "muted") && "text-muted-foreground",
      )}
    >
      <Icon className="size-3.5" />
      {view ? view.label : "Checking…"}
    </span>
  );
}

/**
 * The itsaplan project picker: name, key and team, one entry per project. A key that several
 * teams use shows the team ref instead, and the picked project goes to the server by its ref.
 */
export function ItsaplanProjectPicker({
  value,
  options,
  loading,
  onChange,
  invalid,
}: {
  /** The picked ref, or the bare key a tracker was saved with. */
  value: string;
  options: ItsaplanProjectOption[];
  loading: boolean;
  onChange: (ref: string) => void;
  invalid: boolean;
}) {
  const id = useId();
  const selected = matchProject(value, options) as ItsaplanProjectOption | undefined;
  const sharedKey = !selected && options.filter((o) => o.key === value).length > 1;
  return (
    <div className="grid max-w-md gap-1">
      <label htmlFor={id} className="sr-only">
        itsaplan project
      </label>
      <select
        id={id}
        className={SELECT}
        value={selected?.ref ?? value}
        disabled={loading}
        aria-invalid={invalid || sharedKey || undefined}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="" disabled>
          {loading ? "Loading projects…" : "Pick a project"}
        </option>
        {value && !selected && !loading && (
          <option value={value} disabled={sharedKey}>
            {sharedKey
              ? `${value} (several teams use this key: pick one)`
              : `${value} (not in the connected account's list)`}
          </option>
        )}
        {options.map((o) => (
          <option key={o.ref} value={o.ref}>
            {o.label}
          </option>
        ))}
      </select>
      {sharedKey && (
        <p className="text-2xs text-status-waiting">
          Several of your teams have a project {value}. Pick the one this project works from.
        </p>
      )}
      {selected?.shared && (
        <p className="text-2xs text-muted-foreground">
          Several teams use the key {selected.key}: CodeDen saves this one as {selected.ref}.
        </p>
      )}
    </div>
  );
}

/** itsaplan type name → CodeDen issue type, for names the default mapping gets wrong. */
export function TypeOverridesEditor({
  rows,
  problems,
  onChange,
}: {
  rows: TypeOverrideRow[];
  problems: Record<number, string>;
  onChange: (rows: TypeOverrideRow[]) => void;
}) {
  const id = useId();
  const set = (i: number, patch: Partial<TypeOverrideRow>) =>
    onChange(rows.map((r, j) => (j === i ? { ...r, ...patch } : r)));
  return (
    <div className="grid max-w-md gap-2" data-testid="type-overrides">
      {rows.length === 0 && (
        <p className="text-2xs text-muted-foreground">
          No overrides: itsaplan's types map by their usual names.
        </p>
      )}
      {rows.map((row, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: rows have no identity of their own while typed
        <div key={i} className="grid gap-1">
          <div className="flex items-center gap-2">
            <Input
              aria-label={`itsaplan type name ${i + 1}`}
              value={row.name}
              placeholder="e.g. Story"
              aria-invalid={problems[i] ? true : undefined}
              aria-describedby={problems[i] ? `${id}-p${i}` : undefined}
              onChange={(e) => set(i, { name: e.target.value })}
              className="h-8 text-xs"
            />
            <span className="text-xs text-muted-foreground">→</span>
            <select
              aria-label={`CodeDen type for row ${i + 1}`}
              className={cn(SELECT, "w-28")}
              value={row.type}
              onChange={(e) => set(i, { type: e.target.value as TrackerIssueType })}
            >
              {ISSUE_TYPES.map((t) => (
                <option key={t} value={t}>
                  {t}
                </option>
              ))}
            </select>
            <Button
              size="icon"
              variant="ghost"
              className="size-8 shrink-0"
              aria-label={`Remove row ${i + 1}`}
              onClick={() => onChange(rows.filter((_, j) => j !== i))}
            >
              <X />
            </Button>
          </div>
          {problems[i] && (
            <p id={`${id}-p${i}`} className="text-2xs text-destructive">
              {problems[i]}
            </p>
          )}
        </div>
      ))}
      <div>
        <Button
          size="sm"
          variant="outline"
          onClick={() => onChange([...rows, { name: "", type: "task" }])}
        >
          <Plus /> Add mapping
        </Button>
      </div>
    </div>
  );
}

/** The re-import warning a change of issue source needs before it is saved (FR-S11). */
export function ResetConfirmDialog({
  open,
  from,
  to,
  saving,
  onConfirm,
  onCancel,
}: {
  open: boolean;
  /** The saved source, or null when the project has no tracker now. */
  from: string | null;
  to: string;
  saving: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  return (
    <AlertDialog open={open} onOpenChange={(next) => !next && onCancel()}>
      <AlertDialogContent data-testid="tracker-reset-dialog">
        <AlertDialogHeader>
          <AlertDialogTitle>Re-import this project's issues?</AlertDialogTitle>
          <AlertDialogDescription>
            This project's issues will come from {to}
            {from ? ` instead of ${from}` : ""}. CodeDen removes the issues and pull requests it
            already synced for this project and imports them again from {to}. Nothing is changed in
            the trackers themselves.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={saving}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            disabled={saving}
            onClick={(e) => {
              e.preventDefault();
              onConfirm();
            }}
          >
            {saving ? "Saving…" : "Remove and re-import"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function kindLabel(kind: TrackerKindChoice, projectKey?: string): string {
  return kind === "itsaplan" && projectKey ? `itsaplan ${projectKey}` : KIND_LABELS[kind];
}
