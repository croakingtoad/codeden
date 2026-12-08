import { AlertCircle, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { TRACKER_LOAD_ERROR } from "./lifecycle-triggers";

/**
 * In place of the automation editor when the project's tracker settings didn't load (CDEN-232):
 * says so, with the error, and offers a retry. Without the tracker's flags the editor can't tell
 * which lifecycle triggers fire here, so it must not guess "none" and mark a saved one unavailable.
 */
export function TrackerLoadError({
  error,
  onRetry,
  retrying,
}: {
  error: Error;
  onRetry: () => void;
  retrying: boolean;
}) {
  return (
    <div
      role="alert"
      className="flex flex-col items-center gap-2 rounded-xl border border-status-failed/40 bg-status-failed/5 px-6 py-6 text-center"
      data-testid="tracker-load-error"
    >
      <AlertCircle className="size-5 text-status-failed" />
      <p className="max-w-md text-sm font-medium">{TRACKER_LOAD_ERROR}</p>
      {error.message && (
        <p className="max-w-md break-words text-xs leading-relaxed text-muted-foreground">
          {error.message}
        </p>
      )}
      <Button size="xs" variant="outline" onClick={onRetry} disabled={retrying}>
        <RefreshCw className={cn("size-3", retrying && "animate-spin")} />
        {retrying ? "Retrying…" : "Retry"}
      </Button>
    </div>
  );
}
