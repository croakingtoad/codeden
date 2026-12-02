import type { AppServices } from "../../../services/container";
import type { ToolAvailabilityContext } from "../../define";

/**
 * Code-host tools (PRs, evidence) are listed only for callers in a GitHub project (§9: local-only
 * projects get no PR or evidence flow). Without a caller context they stay listed.
 */
export function inGithubProject(services: AppServices, caller?: ToolAvailabilityContext): boolean {
  if (!caller) return true;
  if (!caller.projectId) return false;
  try {
    return services.projects.get(caller.projectId).kind === "github";
  } catch {
    return false;
  }
}

/**
 * Issue tools are listed only for callers in a project with an issue tracker (FR-S10): its kind
 * doesn't matter, only that the tracker registry resolves one. Without a caller context they stay
 * listed.
 */
export function inTrackerProject(services: AppServices, caller?: ToolAvailabilityContext): boolean {
  if (!caller) return true;
  if (!caller.projectId) return false;
  try {
    return services.trackers.forProject(services.projects.get(caller.projectId)) !== null;
  } catch {
    return false;
  }
}
