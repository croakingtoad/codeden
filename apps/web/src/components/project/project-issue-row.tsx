import type { GithubIssue } from "@codeden/contracts";
import { Link } from "@tanstack/react-router";
import { ArrowUpRight, CircleDot, MessageSquare } from "lucide-react";
import type { ReactNode } from "react";
import { LabelChip } from "@/components/github/github-bits";
import { ago } from "@/lib/format";
import { issueKey } from "@/lib/issue-key";
import { platform } from "@/lib/platform";
import { cn } from "@/lib/utils";

/**
 * One issue in the Issues tab. The flat list (GitHub) passes no extras; the lifecycle tree
 * indents it by `depth`, dims a parent kept only for context, and adds its badges and type.
 */
export function IssueRow({
  issue,
  depth = 0,
  dim = false,
  meta,
  badges,
}: {
  issue: GithubIssue;
  depth?: number;
  dim?: boolean;
  /** Leads the second line, e.g. the issue's type. */
  meta?: ReactNode;
  /** Before the labels, e.g. cycle and blocked badges. */
  badges?: ReactNode;
}) {
  return (
    <div
      className={cn("flex items-center gap-3 px-3 py-2", dim && "opacity-60")}
      style={depth > 0 ? { paddingLeft: `${0.75 + depth * 1.25}rem` } : undefined}
      data-testid="project-issue-row"
      data-depth={depth > 0 ? depth : undefined}
    >
      <CircleDot
        className={cn(
          "size-3.5 shrink-0",
          issue.state === "open" ? "text-status-done" : "text-chart-4",
        )}
      />
      <button
        type="button"
        onClick={() => platform.openExternal(issue.url)}
        className="min-w-0 flex-1 text-left"
      >
        <span className="block truncate text-[13px] hover:underline">
          {issue.title}{" "}
          <span className="text-muted-foreground" data-testid="issue-key">
            {issueKey(issue)}
          </span>
        </span>
        <span className="flex items-center gap-1.5 text-3xs text-muted-foreground">
          {meta}
          {issue.author ?? "unknown"} · updated {ago(issue.updatedAt)}
          {issue.comments > 0 && (
            <span className="inline-flex items-center gap-0.5">
              · <MessageSquare className="size-2.5" /> {issue.comments}
            </span>
          )}
        </span>
      </button>
      {badges}
      <span className="hidden max-w-56 flex-wrap justify-end gap-1 sm:flex">
        {issue.labels.slice(0, 4).map((l) => (
          <LabelChip key={l} name={l} />
        ))}
      </span>
      {issue.sessionIds[0] && (
        <Link
          to="/sessions/$sessionId"
          params={{ sessionId: issue.sessionIds[0] }}
          className="inline-flex items-center gap-0.5 text-3xs text-primary hover:underline"
        >
          Session <ArrowUpRight className="size-3" />
        </Link>
      )}
    </div>
  );
}
