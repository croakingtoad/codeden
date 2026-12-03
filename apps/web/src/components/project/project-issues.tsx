import {
  type GithubIssue,
  type GithubIssuesResponse,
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
import { TrackerNoticeView } from "@/components/project/project-tracker-parts";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useClient } from "@/lib/api";
import type { GithubState } from "@/lib/api/feature-apis";
import { ago } from "@/lib/format";
import { issueKey } from "@/lib/issue-key";
import { platform } from "@/lib/platform";
import { availabilityView, describeTrackerError, type TrackerNotice } from "@/lib/project-tracker";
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
 * Why a tracker that isn't on the code host isn't ready, from the issues response: its
 * availability (as the tracker settings show it), or the connection an older server sends.
 */
export function trackerUnavailable(data: GithubIssuesResponse | undefined): TrackerNotice | null {
  if (!data) return null;
  if (data.availability) return availabilityView(data.availability).notice;
  if (data.connection.connected) return null;
  return {
    code: "tracker_unavailable",
    title: "Tracker unavailable",
    detail: data.connection.message ?? "The issue tracker isn't ready.",
    link: null,
  };
}

/**
 * A failed Sync now of a tracker that isn't on the code host, with what went wrong (e.g. itsaplan
 * not connected) and where to fix it.
 */
function SyncFailed({ error }: { error: Error }) {
  const notice = describeTrackerError(error);
  return <TrackerNoticeView notice={{ ...notice, title: `Sync failed: ${notice.title}` }} />;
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
  // The response describes the project's own tracker (CDEN-121): GitHub's connection and sync for
  // GitHub Issues, the tracker's readiness and its own poll otherwise. Sync now syncs that tracker.
  const onCodeHost = trackerOnCodeHost(project.tracker);
  const sync = useMutation({
    mutationFn: () => client.github.sync(project.id),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["github"] }),
    onError: (e) => toast.error("Sync failed", { description: e.message }),
    // Settles the list too: a failed sync records its error, which the sync line shows.
    onSettled: () => void queryClient.invalidateQueries({ queryKey: ["github", "issues"] }),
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
  const connection = issues.data?.connection;
  if (onCodeHost && connection && !connection.connected) {
    return <GithubUnavailable connection={connection} />;
  }
  // Any other tracker that isn't ready says why above its (empty) list, and can still be synced.
  const unavailable = onCodeHost ? null : trackerUnavailable(issues.data);
  const list = issues.data?.issues ?? [];

  return (
    <div className="space-y-6" data-testid="project-issues">
      <ListToolbar
        state={state}
        onState={setState}
        sync={issues.data?.sync}
        onSync={() => sync.mutate()}
        syncing={sync.isPending}
        source={trackerSource(project.tracker)}
      />
      {/* GitHub's sync failures stay a toast, as they always were (CDEN-148): the tracker
          describer below knows itsaplan's errors, not GitHub's. */}
      {sync.isError && !onCodeHost && <SyncFailed error={sync.error} />}
      {unavailable && <TrackerNoticeView notice={unavailable} tone="warning" />}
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
