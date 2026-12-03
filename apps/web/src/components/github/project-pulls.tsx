import type { GithubPr, Project } from "@codeden/contracts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { toast } from "sonner";
import { PrBadge, SectionLabel } from "@/components/common/bits";
import { Dialog, DialogContent, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Skeleton } from "@/components/ui/skeleton";
import { useClient } from "@/lib/api";
import type { GithubState } from "@/lib/api/feature-apis";
import { ago } from "@/lib/format";
import { ChecksBadge, GithubUnavailable, ReviewDecisionBadge } from "./github-bits";
import { ListBox, ListError, ListToolbar } from "./list-bits";
import { PrDetailsView } from "./pr-details";
import { CheckRemoteButton, RemoteWarningBanner } from "./remote-check";

function PrRow({ pr, onOpen }: { pr: GithubPr; onOpen: () => void }) {
  return (
    <button
      type="button"
      onClick={onOpen}
      className="flex w-full items-center gap-3 px-3 py-2 text-left hover:bg-accent/40"
      data-testid="github-pr-row"
    >
      <PrBadge pr={pr} />
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[13px] font-medium">{pr.title}</span>
        <span className="block truncate text-3xs text-muted-foreground">
          {pr.author ?? "unknown"} · {pr.headBranch} · updated {ago(pr.updatedAt)}
        </span>
      </span>
      <ReviewDecisionBadge decision={pr.reviewDecision} />
      <ChecksBadge checks={pr.checks} />
      {pr.sessionId && (
        <span className="rounded-full border border-primary/30 px-1.5 py-px text-3xs text-primary">
          session
        </span>
      )}
    </button>
  );
}

/**
 * Project "Pull requests" tab (§9, FR-U2): the code host's pull requests with review state and
 * checks. Pull requests come from GitHub whatever the issue tracker; a local-only project has
 * none, and says so.
 */
export function ProjectPullRequests({ project }: { project: Project }) {
  const client = useClient();
  const queryClient = useQueryClient();
  const [state, setState] = useState<GithubState>("open");
  const [openPr, setOpenPr] = useState<GithubPr | null>(null);
  const github = project.kind === "github";
  const prs = useQuery({
    queryKey: ["github", "prs", project.id, state],
    queryFn: () => client.github.prs(project.id, state),
    enabled: github,
  });
  const sync = useMutation({
    mutationFn: () => client.github.sync(project.id),
    onSuccess: () => void queryClient.invalidateQueries({ queryKey: ["github"] }),
    onError: (e) => toast.error("Sync failed", { description: e.message }),
  });

  if (!github) {
    return (
      <GithubUnavailable
        localOnly
        message="This project has no GitHub remote, so there are no pull requests. Sessions, worktrees, diffs and automations work without one."
        action={<CheckRemoteButton projectId={project.id} />}
      />
    );
  }
  const connection = prs.data?.connection;
  if (connection && !connection.connected) return <GithubUnavailable connection={connection} />;
  const list = prs.data?.prs ?? [];

  return (
    <div className="space-y-6" data-testid="project-pulls">
      <RemoteWarningBanner project={project} />
      <ListToolbar
        state={state}
        onState={setState}
        sync={prs.data?.sync}
        onSync={() => sync.mutate()}
        syncing={sync.isPending}
      />
      <section>
        <SectionLabel className="mb-2">
          {prs.isError ? "Pull requests" : `Pull requests · ${list.length}`}
        </SectionLabel>
        {prs.isLoading ? (
          <Skeleton className="h-24 rounded-xl" />
        ) : prs.isError ? (
          <ListError
            what="pull requests"
            error={prs.error}
            onRetry={() => void prs.refetch()}
            retrying={prs.isFetching}
          />
        ) : (
          <ListBox empty="No pull requests.">
            {list.map((pr) => (
              <PrRow key={pr.id} pr={pr} onOpen={() => setOpenPr(pr)} />
            ))}
          </ListBox>
        )}
      </section>
      <Dialog open={Boolean(openPr)} onOpenChange={(o) => !o && setOpenPr(null)}>
        <DialogContent className="max-h-[85vh] overflow-y-auto sm:max-w-4xl">
          <DialogHeader>
            <DialogTitle>Pull request #{openPr?.number}</DialogTitle>
          </DialogHeader>
          {openPr && <PrDetailsView prId={openPr.id} />}
        </DialogContent>
      </Dialog>
    </div>
  );
}
