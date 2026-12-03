import type { LucideIcon } from "lucide-react";
import { RefreshCw } from "lucide-react";
import type { ReactNode } from "react";
import { Button } from "@/components/ui/button";
import type { GithubState } from "@/lib/api/feature-apis";
import { ago } from "@/lib/format";
import { cn } from "@/lib/utils";

/**
 * Pieces shared by the project's Issues and Pull requests tabs (FR-U2): the open / closed / all
 * filter with the sync line, the bordered list, and the plain empty state of a tab that doesn't
 * apply to the project.
 */

const STATES: GithubState[] = ["open", "closed", "all"];

export interface SyncLine {
  lastError: string | null;
  lastSyncAt: string | null;
}

export function ListToolbar({
  state,
  onState,
  sync,
  onSync,
  syncing,
  source,
  syncLine = true,
}: {
  state: GithubState;
  onState: (s: GithubState) => void;
  /** The last sync, when the list comes from a synced source. */
  sync?: SyncLine | null;
  /** Sync now; the button is left out when there is nothing this screen can sync. */
  onSync?: () => void;
  syncing?: boolean;
  /** Where the list comes from, e.g. `itsaplan · SHOP`. */
  source?: ReactNode;
  /** Shows the last sync; off when `sync` doesn't describe this list's source. */
  syncLine?: boolean;
}) {
  return (
    <div className="flex items-center gap-2">
      <div className="flex items-center gap-0.5 rounded-lg border border-border bg-card/50 p-0.5 text-xs">
        {STATES.map((s) => (
          <button
            key={s}
            type="button"
            onClick={() => onState(s)}
            aria-pressed={state === s}
            className={cn(
              "h-7 rounded-md px-2.5 capitalize text-muted-foreground hover:text-foreground",
              state === s && "bg-accent text-foreground",
            )}
          >
            {s}
          </button>
        ))}
      </div>
      {source && <span className="text-3xs text-muted-foreground">{source}</span>}
      {syncLine && (
        <span className="ml-auto text-3xs text-muted-foreground" data-testid="sync-line">
          {sync?.lastError
            ? `Sync error: ${sync.lastError}`
            : sync?.lastSyncAt
              ? `Synced ${ago(sync.lastSyncAt)}`
              : "Not synced yet"}
        </span>
      )}
      {onSync && (
        <Button
          size="xs"
          variant="outline"
          onClick={onSync}
          disabled={syncing}
          className={cn(!syncLine && "ml-auto")}
        >
          <RefreshCw className={cn(syncing && "animate-spin")} /> Sync
        </Button>
      )}
    </div>
  );
}

export function ListBox({ children, empty }: { children: ReactNode[]; empty: string }) {
  return (
    <div className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
      {children.length > 0 ? (
        children
      ) : (
        <p className="px-3 py-6 text-center text-xs text-muted-foreground">{empty}</p>
      )}
    </div>
  );
}

/** A tab with nothing to show for this project, and why. */
export function TabEmptyState({
  icon: Icon,
  title,
  body,
  action,
  testId,
}: {
  icon: LucideIcon;
  title: string;
  body: string;
  action?: ReactNode;
  testId?: string;
}) {
  return (
    <div
      className="flex flex-col items-center gap-2 rounded-xl border border-dashed border-border px-6 py-8 text-center"
      data-testid={testId}
    >
      <Icon className="size-5 text-muted-foreground" />
      <p className="text-sm font-medium">{title}</p>
      <p className="max-w-sm text-xs leading-relaxed text-muted-foreground">{body}</p>
      {action}
    </div>
  );
}
