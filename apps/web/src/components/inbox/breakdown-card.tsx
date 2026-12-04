import type { BreakdownChild, BreakdownRevision, InboxItem, IssueRef } from "@codeden/contracts";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Check, ExternalLink, ListTree, MessageSquareWarning, SquarePen } from "lucide-react";
import { useEffect, useRef } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { useClient } from "@/lib/api";
import { ago } from "@/lib/format";
import { issueKey } from "@/lib/issue-key";
import { platform } from "@/lib/platform";
import { BreakdownDecisionControls, breakdownKey } from "./breakdown-decision";

/** "1, 2": the earlier siblings a child waits for, by their number in the list. */
const positions = (indexes: number[]) => indexes.map((i) => i + 1).join(", ");

/** One proposed child: its number, title, type, phase, what it waits for, and its checklist. */
function ChildRow({ child, index }: { child: BreakdownChild; index: number }) {
  const meta = [
    child.type,
    child.phase && `Phase ${child.phase}`,
    child.blockedBy.length > 0 && `Waits for ${positions(child.blockedBy)}`,
  ].filter((m): m is string => Boolean(m));
  return (
    <li className="flex gap-2.5 px-3 py-2" data-testid="breakdown-child">
      <span className="mt-px w-4 shrink-0 text-right text-2xs font-medium text-muted-foreground tabular-nums">
        {index + 1}
      </span>
      <div className="min-w-0 flex-1">
        <div className="text-[13px] font-medium">{child.title}</div>
        {meta.length > 0 && (
          <div className="mt-0.5 flex flex-wrap gap-1">
            {meta.map((m) => (
              <span
                key={m}
                className="rounded-full bg-muted px-1.5 py-px text-3xs text-muted-foreground"
              >
                {m}
              </span>
            ))}
          </div>
        )}
        {child.body && (
          <p className="mt-1 line-clamp-2 text-2xs leading-relaxed text-muted-foreground">
            {child.body}
          </p>
        )}
        {child.checklist.length > 0 && (
          <ul className="mt-1 space-y-0.5" aria-label={`Checklist of ${child.title}`}>
            {child.checklist.map((entry) => (
              <li key={entry} className="flex items-start gap-1.5 text-2xs">
                <span className="mt-[3px] size-2.5 shrink-0 rounded-[3px] border border-border" />
                {entry}
              </li>
            ))}
          </ul>
        )}
      </div>
    </li>
  );
}

/** Where a revision stands once it is no longer waiting, in a sentence. */
function decidedText(revision: BreakdownRevision): string | null {
  const d = revision.decision;
  if (!d) return revision.superseded ? "A newer revision replaced this one." : null;
  const when = ago(d.at);
  switch (d.state) {
    case "approved":
      if (d.applyError) {
        const total = revision.children.length;
        const made =
          d.createdKeys.length > 0
            ? `created ${d.createdKeys.length} of ${total} children (${d.createdKeys.join(", ")})`
            : `created none of its ${total} children`;
        return `Approved ${when}, but it stopped: it ${made}, then the tracker failed (${d.applyError}). The other ${total - d.createdKeys.length} were not created: Resume creates them, and none is created twice.`;
      }
      if (d.createdKeys.length < revision.children.length) {
        return `Approved ${when}, but it didn't finish (CodeDen stopped while creating the children): Resume creates the missing ones, and none is created twice.`;
      }
      return d.by === "factory"
        ? `Approved by the dark factory ${when}.`
        : `Approved ${when}${d.createdKeys.length > 0 ? `: created ${d.createdKeys.join(", ")}` : ""}.`;
    case "changes_requested":
      return `Changes requested ${when}: the project manager revises the breakdown.`;
    case "edited":
      return `Edited in the tracker ${when}: the project manager proposes it again.`;
    case "editing":
      return null;
  }
}

/** The proposal (the latest revision) with its decision controls or where it stands. */
function Proposal({
  item,
  epic,
  revisions,
  applying,
}: {
  item: InboxItem;
  epic: IssueRef & { key: string };
  revisions: BreakdownRevision[];
  /** A decision on this breakdown is being carried out now: an unfinished approval is running. */
  applying: boolean;
}) {
  const latest = revisions.at(-1);
  if (!latest) {
    return <p className="text-[13px] text-muted-foreground">No breakdown was proposed yet.</p>;
  }
  const before = revisions.at(-2);
  const editing = latest.decision?.state === "editing";
  const open = item.status === "open" && !latest.superseded;
  const waiting = open && (!latest.decision || editing);
  const d = latest.decision;
  const unfinished =
    open &&
    d?.state === "approved" &&
    (!!d.applyError || d.createdKeys.length < latest.children.length);
  const stopped = unfinished && !applying;
  const decided = unfinished && applying ? "Creating the children…" : decidedText(latest);
  return (
    <>
      {before?.decision?.state === "changes_requested" && before.decision.feedback && (
        <p className="text-2xs text-muted-foreground" data-testid="breakdown-earlier-feedback">
          You asked for changes to revision {before.revision}:{" "}
          <span className="text-foreground">{before.decision.feedback}</span>
        </p>
      )}
      <ol className="divide-y divide-border rounded-lg border border-border bg-surface">
        {latest.children.map((child, i) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: a child is its position (blockedBy names positions)
          <ChildRow key={`${i}:${child.title}`} child={child} index={i} />
        ))}
      </ol>
      {editing && (
        <p
          className="flex items-start gap-2 rounded-lg border border-status-waiting/35 bg-status-waiting/[0.06] px-3 py-2 text-[13px]"
          data-testid="breakdown-editing"
        >
          <SquarePen className="mt-0.5 size-3.5 shrink-0 text-status-waiting" />
          <span>
            Editing in the tracker. Change {issueKey(epic)} or its linked PRD, then choose{" "}
            <span className="font-medium">Done editing</span>: the project manager proposes the
            breakdown again from the edited source.
          </span>
        </p>
      )}
      {waiting ? (
        <BreakdownDecisionControls
          projectId={latest.projectId}
          epic={epic}
          revision={latest.revision}
          editing={editing}
        />
      ) : (
        <p className="flex items-start gap-2 text-2xs text-muted-foreground">
          {latest.decision?.state === "approved" && !unfinished ? (
            <Check className="mt-px size-3.5 shrink-0 text-status-done" />
          ) : (
            <MessageSquareWarning className="mt-px size-3.5 shrink-0 text-status-waiting" />
          )}
          <span data-testid="breakdown-decided">{decided ?? "Resolved."}</span>
        </p>
      )}
      {stopped && (
        <BreakdownDecisionControls
          projectId={latest.projectId}
          epic={epic}
          revision={latest.revision}
          editing={false}
          stopped
        />
      )}
    </>
  );
}

/**
 * A breakdown to approve (FR-L8): the children the project manager proposes for an epic, with
 * their phase, checklist and the siblings each waits for. Nothing reaches the tracker until a
 * person approves it, asks for changes (the PM proposes a new revision) or edits the epic in the
 * tracker first.
 */
export function BreakdownCard({ item }: { item: InboxItem }) {
  const client = useClient();
  const epic = item.issue?.key ? { ...item.issue, key: item.issue.key } : null;
  const projectId = item.projectId;
  const epicKey = epic?.key;
  const query = useQuery({
    queryKey: breakdownKey(projectId ?? "", epic?.key ?? ""),
    queryFn: () => client.breakdowns.get(projectId ?? "", epic?.key ?? ""),
    enabled: Boolean(projectId && epic),
  });
  const latest = query.data?.revisions.at(-1);
  // A new revision (or a decision) updates the inbox item: read the breakdown again when it does.
  const queryClient = useQueryClient();
  const seen = useRef(item.updatedAt);
  useEffect(() => {
    if (seen.current === item.updatedAt || !projectId || !epicKey) return;
    seen.current = item.updatedAt;
    void queryClient.invalidateQueries({ queryKey: breakdownKey(projectId, epicKey) });
  }, [item.updatedAt, projectId, epicKey, queryClient]);

  return (
    <div className="rounded-xl border border-border bg-card" data-testid="breakdown-card">
      <div className="flex items-center gap-2 border-b border-border px-4 py-2 text-2xs">
        <ListTree className="size-3.5 text-primary" />
        <span className="font-semibold tracking-wider text-primary uppercase">
          Breakdown to approve
        </span>
        {latest && (
          <span
            className="ml-auto rounded-full bg-muted px-2 py-px font-medium text-muted-foreground"
            data-testid="breakdown-revision"
          >
            Revision {latest.revision} · {latest.children.length}{" "}
            {latest.children.length === 1 ? "child" : "children"}
          </span>
        )}
      </div>
      <div className="space-y-3 px-4 py-3">
        <div className="flex items-start gap-2">
          <h3 className="min-w-0 flex-1 text-[14px] font-medium">{item.title}</h3>
          {epic && (
            <button
              type="button"
              onClick={() => platform.openExternal(epic.url)}
              className="flex shrink-0 items-center gap-1 text-2xs text-muted-foreground hover:text-foreground"
            >
              <ExternalLink className="size-3" />
              {issueKey(epic)}
            </button>
          )}
        </div>
        {!projectId || !epic ? (
          <p className="whitespace-pre-wrap text-[13px] text-muted-foreground">{item.body}</p>
        ) : query.isPending ? (
          <Skeleton className="h-28 w-full rounded-lg" />
        ) : query.isError ? (
          <div className="space-y-1">
            <p className="text-2xs text-status-failed">
              Couldn't load the breakdown: {query.error.message}
            </p>
            <p className="whitespace-pre-wrap text-[13px] text-muted-foreground">{item.body}</p>
          </div>
        ) : (
          <Proposal
            item={item}
            epic={epic}
            revisions={query.data.revisions}
            applying={query.data.applying}
          />
        )}
      </div>
    </div>
  );
}
