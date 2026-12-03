import {
  type GithubIssue,
  hasIssueTracker,
  type Project,
  type ProjectTracker,
  trackerOnCodeHost,
} from "@codeden/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowUpRight, CircleDot, MessageSquare } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { SectionLabel } from "@/components/common/bits";
import { GithubUnavailable, LabelChip } from "@/components/github/github-bits";
import { ListBox, ListError, ListToolbar, TabEmptyState } from "@/components/github/list-bits";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useClient } from "@/lib/api";
import type { GithubState } from "@/lib/api/feature-apis";
import { ago } from "@/lib/format";
import { issueKey } from "@/lib/issue-key";
import { platform } from "@/lib/platform";
import { cn } from "@/lib/utils";

function IssueRow({ issue }: { issue: GithubIssue }) {
  return (
    <div className="flex items-center gap-3 px-3 py-2" data-testid="project-issue-row">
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
          {issue.author ?? "unknown"} · updated {ago(issue.updatedAt)}
          {issue.comments > 0 && (
            <span className="inline-flex items-center gap-0.5">
              · <MessageSquare className="size-2.5" /> {issue.comments}
            </span>
          )}
        </span>
      </button>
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

/** Where the issues come from, in the toolbar: `GitHub Issues`, `itsaplan · CDEN`. */
export function trackerSource(tracker: ProjectTracker): string | null {
  if (!tracker) return null;
  if (trackerOnCodeHost(tracker)) return "GitHub Issues";
  return `itsaplan · ${tracker.projectRef ?? tracker.projectKey}`;
}

/**
 * Project "Issues" tab (FR-U2): the issues of the project's tracker, whatever its kind, named by
 * their tracker key. A project without a tracker says so and points at Settings.
 */
export function ProjectIssues({
  project,
  onChooseTracker,
}: {
  project: Project;
  /** Opens the project's settings, where the issue tracker is chosen. */
  onChooseTracker?: () => void;
}) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [state, setState] = useState<GithubState>("open");
  const tracked = hasIssueTracker(project);
  const issues = useQuery({
    queryKey: ["github", "issues", project.id, state],
    queryFn: () => client.github.issues(project.id, state),
    enabled: tracked,
  });
  // Sync now and its status line are GitHub's sync: they only cover issues that live on GitHub
  // (an itsaplan tracker's own sync status is CDEN-121).
  const onCodeHost = trackerOnCodeHost(project.tracker);
  const sync = useMutation({
    mutationFn: () => client.github.sync(project.id),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["github"] }),
    onError: (e) => toast.error("Sync failed", { description: e.message }),
  });

  if (!tracked) {
    return (
      <TabEmptyState
        icon={CircleDot}
        title="No issue tracker"
        body="This project doesn't take issues from a tracker. Choose one in the project's settings to list its issues here."
        testId="project-issues-none"
        action={
          onChooseTracker && (
            <Button size="xs" variant="outline" onClick={onChooseTracker}>
              Choose an issue tracker
            </Button>
          )
        }
      />
    );
  }
  // The connection is GitHub's: it only matters when the issues live on GitHub.
  const connection = issues.data?.connection;
  if (onCodeHost && connection && !connection.connected) {
    return <GithubUnavailable connection={connection} />;
  }
  const list = issues.data?.issues ?? [];

  return (
    <div className="space-y-6" data-testid="project-issues">
      <ListToolbar
        state={state}
        onState={setState}
        sync={issues.data?.sync}
        syncLine={onCodeHost}
        onSync={onCodeHost ? () => sync.mutate() : undefined}
        syncing={sync.isPending}
        source={trackerSource(project.tracker)}
      />
      <section>
        <SectionLabel className="mb-2">
          {issues.isError ? "Issues" : `Issues · ${list.length}`}
        </SectionLabel>
        {issues.isLoading ? (
          <Skeleton className="h-24 rounded-xl" />
        ) : issues.isError ? (
          <ListError
            what="issues"
            error={issues.error}
            onRetry={() => void issues.refetch()}
            retrying={issues.isFetching}
          />
        ) : (
          <ListBox empty="No issues.">
            {list.map((issue) => (
              <IssueRow key={issueKey(issue)} issue={issue} />
            ))}
          </ListBox>
        )}
      </section>
    </div>
  );
}
