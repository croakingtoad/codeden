import type { Session } from "@codeden/contracts";

/** Whether the page at `pathname` belongs to the project: one of its pages or sessions. */
export function showsProject(pathname: string, projectId: string, sessions: Session[]): boolean {
  if (pathname === `/projects/${projectId}` || pathname.startsWith(`/projects/${projectId}/`)) {
    return true;
  }
  return sessions.some((s) => pathname === `/sessions/${s.id}`);
}

/** The project page's tabs; Issues come from the tracker, Pull requests from GitHub (FR-U2). */
export type ProjectTab = "overview" | "issues" | "pulls" | "settings";

export interface ProjectSearch {
  newSession?: boolean;
  tab?: ProjectTab;
  archived?: boolean;
}

/** The project page's URL search, validated. Unknown tabs open the overview. */
export function projectSearch(s: Record<string, unknown>): ProjectSearch {
  return {
    ...(s.newSession ? { newSession: true } : {}),
    ...(s.tab === "issues" || s.tab === "pulls" || s.tab === "settings" ? { tab: s.tab } : {}),
    // The single "GitHub" tab became Issues and Pull requests (FR-U2): old links open the PRs.
    ...(s.tab === "github" ? { tab: "pulls" as const } : {}),
    // The sessions list shows archived sessions (from the sidebar's "N archived" row).
    ...(s.archived ? { archived: true } : {}),
  };
}
