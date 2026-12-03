import type { GitHubRepo, Project, ProjectTracker } from "@codeden/contracts";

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

/**
 * True when saving `next` over `before` (the same project) points its issues at another source
 * (FR-S11): the check `project.updated` makes in the projector, before it is appended.
 */
export function projectSourceChanged(before: Project, next: Project): boolean {
  const key = projectSourceKey(next);
  return key !== null && key !== projectSourceKey(before);
}

/**
 * True when a `project.updated` points an existing project's issues at another source (FR-S11),
 * so its synced issues no longer belong to it. A project left with no tracker keeps what was
 * synced, as a project that loses its GitHub remote does.
 */
export function trackerSourceChanged(
  before: { tracker: ProjectTracker; github: GitHubRepo | null } | undefined,
  next: Project,
): boolean {
  if (!before) return false;
  const key = projectSourceKey(next);
  return key !== null && key !== trackerSourceKey(before.tracker, before.github);
}
