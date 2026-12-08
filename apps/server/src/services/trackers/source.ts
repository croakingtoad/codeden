import type { GitHubRepo, Project, ProjectTracker } from "@codeden/contracts";
import { and, eq } from "drizzle-orm";
import { trackerIssues } from "../../db/schema";
import type { Tx } from "../../events/projection-db";

/**
 * Where a project's issues come from: the tracker kind and its origin (the GitHub repository,
 * itsaplan's base URL and project key). Settings that don't change which issues are synced
 * (itsaplan's identity, missing labels, type overrides, phase toggles) are not part of it.
 * Null when the project has no tracker.
 */
function trackerSourceKey(
  tracker: ProjectTracker,
  github: Pick<GitHubRepo, "owner" | "repo"> | null,
): string | null {
  if (!tracker) return null;
  switch (tracker.kind) {
    case "github":
      return github ? `github ${github.owner}/${github.repo}`.toLowerCase() : null;
    case "itsaplan": {
      const url = new URL(tracker.baseUrl);
      const project = tracker.projectRef ?? tracker.projectKey;
      return `itsaplan ${url.origin}${url.pathname.replace(/\/+$/, "")} ${project}`;
    }
  }
}

function projectSourceKey(project: Project): string | null {
  return trackerSourceKey(project.tracker, project.kind === "github" ? project.github : null);
}

/**
 * Everything whose change makes `project.updated` reset the project's synced issues, PRs and
 * cursors (its GitHub repository and its issue source). A poll that read the project under
 * another key is stale: it must neither append nor save its cursor.
 */
export function projectResetKey(project: Project | undefined): string | null {
  if (!project) return null;
  const repo = project.kind === "github" ? `${project.github.owner}/${project.github.repo}` : "";
  return `${repo.toLowerCase()}\n${projectSourceKey(project) ?? ""}`;
}

const resets = new Map<string, number>();

/** Count a reset of the project's synced issues, PRs and cursors (`resetGithubProjection`). */
export function countReset(projectId: string): void {
  resets.set(projectId, (resets.get(projectId) ?? 0) + 1);
}

/**
 * A check that turns true once the project is reset after this call, or now reads under another
 * reset key. A counter, not the key alone: a source changed and changed back (A -> B -> A) ends on
 * the same key, but its reset still wiped the state the poll started from (CDEN-79). In memory,
 * per process: a reset only races the polls of the process that appended it, and a reset whose
 * transaction rolled back costs one dropped poll at most.
 */
export function resetWatch(project: Project, current: () => Project | undefined): () => boolean {
  const key = projectResetKey(project);
  const count = resets.get(project.id) ?? 0;
  return () => (resets.get(project.id) ?? 0) !== count || projectResetKey(current()) !== key;
}

/**
 * The teams (`teamRef`) in the project's synced itsaplan issue URLs (`<web>/<teamRef>/issue/<key>`),
 * read from the projection (a database or the projector's transaction). Null for a URL that
 * isn't one, so it can't vouch for a team.
 */
export function syncedItsaplanTeams(
  db: Pick<Tx, "select">,
  projectId: string,
): Array<string | null> {
  const rows = db
    .select({ url: trackerIssues.url })
    .from(trackerIssues)
    .where(and(eq(trackerIssues.projectId, projectId), eq(trackerIssues.tracker, "itsaplan")))
    .all();
  return rows.map(({ url }) => {
    const team = /\/([^/]+)\/issue\/[^/]+$/.exec(url)?.[1];
    return team ? decodeURIComponent(team) : null;
  });
}

/**
 * True when saving `next` over `before` (the same project) points its issues at another source
 * (FR-S11): the check `project.updated` makes in the projector, before it is appended.
 */
export function projectSourceChanged(
  before: Project,
  next: Project,
  syncedTeams: () => Array<string | null>,
): boolean {
  const key = projectSourceKey(next);
  const was = projectSourceKey(before);
  return (
    key !== null && key !== was && !refOfBareKey(before.tracker, next.tracker, was, syncedTeams)
  );
}

/**
 * True when a `project.updated` points an existing project's issues at another source (FR-S11),
 * so its synced issues no longer belong to it. A project left with no tracker keeps what was
 * synced, as a project that loses its GitHub remote does.
 */
export function trackerSourceChanged(
  before: { tracker: ProjectTracker; github: GitHubRepo | null } | undefined,
  next: Project,
  syncedTeams: () => Array<string | null>,
): boolean {
  if (!before) return false;
  const key = projectSourceKey(next);
  if (key === null) return false;
  const was = trackerSourceKey(before.tracker, before.github);
  return key !== was && !refOfBareKey(before.tracker, next.tracker, was, syncedTeams);
}

/**
 * A tracker saved by a bare itsaplan key, now named by the ref (`<team>.<key>`) of the project it
 * synced from: the same project, picked again once another team started using the key (CDEN-117).
 * It keeps its synced issues and cursor; only the stored name changes. The bare key alone can't
 * say which team's project it named, so the synced issues decide: every one must link to the
 * ref's team. With none synced it is another source (a reset), since a cursor read from the other
 * team's project must not carry over. A tracker saved with a ref is compared by its ref.
 */
function refOfBareKey(
  before: ProjectTracker,
  next: ProjectTracker,
  was: string | null,
  syncedTeams: () => Array<string | null>,
): boolean {
  if (before?.kind !== "itsaplan" || before.projectRef) return false;
  if (next?.kind !== "itsaplan" || !next.projectRef) return false;
  if (trackerSourceKey({ ...next, projectRef: undefined }, null) !== was) return false;
  const suffix = `.${next.projectKey}`;
  if (!next.projectRef.endsWith(suffix)) return false;
  const team = next.projectRef.slice(0, -suffix.length);
  const teams = syncedTeams();
  return teams.length > 0 && teams.every((t) => t === team);
}
