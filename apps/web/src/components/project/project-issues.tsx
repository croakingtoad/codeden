import {
  type GithubIssuesResponse,
  hasIssueTracker,
  type Project,
  type ProjectTracker,
  trackerOnCodeHost,
} from "@codeden/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { CircleDot } from "lucide-react";
import { useState } from "react";
import { toast } from "sonner";
import { useTrackerCapabilities } from "@/components/automations/lifecycle-triggers";
import { SectionLabel } from "@/components/common/bits";
import { GithubUnavailable } from "@/components/github/github-bits";
import { ListBox, ListError, ListToolbar, TabEmptyState } from "@/components/github/list-bits";
import { IssueRow } from "@/components/project/project-issue-row";
import { InitiativeBadge, IssueTree } from "@/components/project/project-issue-tree";
import { TrackerNoticeView } from "@/components/project/project-tracker-parts";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { useClient } from "@/lib/api";
import type { GithubState } from "@/lib/api/feature-apis";
import { issueKey } from "@/lib/issue-key";
import { hasHierarchy } from "@/lib/issue-tree";
import { availabilityView, describeTrackerError, type TrackerNotice } from "@/lib/project-tracker";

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
 * their tracker key. A tracker with a hierarchy (itsaplan) shows them as a tree with cycle and
 * blocked badges and filters (FR-U3); one without (GitHub) keeps the flat list. A tracker with
 * initiatives (`capabilities.initiatives`, FR-L13) adds each issue's initiative badge and, in the
 * tree, a filter by initiative; GitHub shows neither (NFR-3). A project without
 * a tracker says so and points at Settings.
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
  const initiatives = useTrackerCapabilities(project.id).capabilities?.initiatives === true;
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
        ) : hasHierarchy(list) ? (
          <IssueTree issues={list} initiatives={initiatives} />
        ) : (
          <ListBox empty="No issues.">
            {list.map((issue) => (
              <IssueRow
                key={issueKey(issue)}
                issue={issue}
                badges={initiatives ? <InitiativeBadge issue={issue} /> : undefined}
              />
            ))}
          </ListBox>
        )}
      </section>
    </div>
  );
}
