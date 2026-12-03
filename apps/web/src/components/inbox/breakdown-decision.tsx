import {
  BREAKDOWN_FEEDBACK_MAX,
  type BreakdownDecisionRequest,
  type BreakdownResponse,
  type IssueRef,
} from "@codeden/contracts";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Check, CheckCheck, PencilLine, RotateCw, SquarePen } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { ApiRequestError, useClient } from "@/lib/api";
import { issueKey } from "@/lib/issue-key";
import { platform } from "@/lib/platform";

/** The query key of an issue's breakdown revisions. */
export const breakdownKey = (projectId: string, key: string) => ["breakdowns", projectId, key];

type Decision = BreakdownDecisionRequest["decision"];

const DONE: Record<Decision, string> = {
  approve: "Breakdown approved: its children are created under the epic",
  request_changes: "Changes requested: the project manager revises the breakdown",
  edit_in_tracker: "Edit the epic in the tracker, then choose Done editing",
  edited: "The project manager proposes the breakdown again from the edited epic",
  resume: "Approval resumed: the missing children are created under the epic",
};

/** A refused decision, in words: the breakdown moved on since the card showed it. */
function refusal(e: Error): { title: string; description: string } {
  if (e instanceof ApiRequestError && e.code === "breakdown_changed") {
    return {
      title: "The breakdown changed while you were reading it",
      description: "The card now shows the latest revision: check it, then decide again.",
    };
  }
  if (e instanceof ApiRequestError && e.code === "breakdown_not_pending") {
    return {
      title: "This revision was already decided",
      description: "The card now shows where the breakdown is.",
    };
  }
  if (e instanceof ApiRequestError && e.code === "breakdown_apply_failed") {
    return { title: "The approval stopped part way", description: e.message };
  }
  if (e instanceof ApiRequestError && e.code === "pm_unreachable") {
    return { title: "Couldn't reach the project manager", description: e.message };
  }
  return { title: "Couldn't record your decision", description: e.message };
}

/**
 * Approve the latest revision of an epic's breakdown, ask for changes (with what to change), or
 * edit the epic in the tracker first and come back with Done editing. The decision carries the
 * revision shown, so one made on a breakdown the PM revised since is refused (409) and the card
 * refreshes to the latest revision. An approval that stopped part way offers Resume instead.
 */
export function BreakdownDecisionControls({
  projectId,
  epic,
  revision,
  editing,
  stopped = false,
}: {
  projectId: string;
  epic: IssueRef & { key: string };
  /** The revision shown, the one decided. */
  revision: number;
  /** The person chose to edit in the tracker first: Done editing replaces that button. */
  editing: boolean;
  /** The approval stopped part way: only Resume is offered. */
  stopped?: boolean;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [asking, setAsking] = useState(false);
  const [feedback, setFeedback] = useState("");
  const decide = useMutation({
    mutationFn: (req: BreakdownDecisionRequest) =>
      client.breakdowns.decide(projectId, epic.key, req),
    onSuccess: (res: BreakdownResponse, req) => {
      queryClient.setQueryData(breakdownKey(projectId, epic.key), res);
      setAsking(false);
      setFeedback("");
      toast.success(DONE[req.decision], {
        action:
          req.decision === "edit_in_tracker"
            ? { label: `Open ${issueKey(epic)}`, onClick: () => platform.openExternal(epic.url) }
            : undefined,
      });
    },
    onError: (e: Error) => {
      const { title, description } = refusal(e);
      toast.error(title, { description });
      // Show the breakdown as it is now: a newer revision, or the decision made meanwhile.
      void queryClient.invalidateQueries({ queryKey: breakdownKey(projectId, epic.key) });
    },
  });
  const send = (decision: Decision) => {
    const text = feedback.trim();
    decide.mutate(
      decision === "request_changes"
        ? { decision, revision, feedback: text }
        : ({ decision, revision } as BreakdownDecisionRequest),
    );
  };
  const pending = decide.isPending ? decide.variables?.decision : undefined;
  const busy = decide.isPending;
  const text = feedback.trim();

  if (stopped) {
    return (
      <div className="flex flex-wrap items-center gap-1.5" data-testid="breakdown-decision">
        <Button size="sm" onClick={() => send("resume")} disabled={busy}>
          <RotateCw /> {pending === "resume" ? "Resuming…" : "Resume"}
        </Button>
      </div>
    );
  }
  return (
    <div className="space-y-2" data-testid="breakdown-decision">
      <div className="flex flex-wrap items-center gap-1.5">
        <Button size="sm" onClick={() => send("approve")} disabled={busy}>
          <Check /> {pending === "approve" ? "Approving…" : "Approve"}
        </Button>
        <Button
          size="sm"
          variant={asking ? "secondary" : "outline"}
          onClick={() => setAsking((v) => !v)}
          disabled={busy}
          aria-expanded={asking}
        >
          <PencilLine /> Ask for changes
        </Button>
        {editing ? (
          <Button size="sm" variant="outline" onClick={() => send("edited")} disabled={busy}>
            <CheckCheck /> {pending === "edited" ? "Sending…" : "Done editing"}
          </Button>
        ) : (
          <Button
            size="sm"
            variant="ghost"
            className="text-muted-foreground"
            onClick={() => send("edit_in_tracker")}
            disabled={busy}
          >
            <SquarePen /> {pending === "edit_in_tracker" ? "Saving…" : "Edit in tracker first"}
          </Button>
        )}
      </div>
      {asking && (
        <div className="space-y-1.5">
          <Textarea
            value={feedback}
            onChange={(e) => setFeedback(e.target.value)}
            maxLength={BREAKDOWN_FEEDBACK_MAX}
            placeholder="What should change? The project manager revises the breakdown and asks you again."
            aria-label="What to change in the breakdown"
            className="min-h-20 text-[13px]"
            autoFocus
          />
          <div className="flex items-center gap-2">
            <Button size="sm" onClick={() => send("request_changes")} disabled={busy || !text}>
              {pending === "request_changes" ? "Sending…" : "Send to the project manager"}
            </Button>
            <span className="ml-auto text-3xs text-muted-foreground tabular-nums">
              {feedback.length} / {BREAKDOWN_FEEDBACK_MAX}
            </span>
          </div>
        </div>
      )}
    </div>
  );
}
