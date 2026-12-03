import {
  type AutomationEventName,
  isTrackerLogin,
  type ProjectTracker,
  type TrackerKind,
} from "@codeden/contracts";
import { KIND_LABELS } from "@/lib/project-tracker";

/**
 * The trigger's authors filter (CDEN-33/37): each entry is `github:octocat`, `itsaplan:qwenny`, or
 * a bare login on the project's tracker (GitHub when it has none). An issue event's author is on
 * the issue's tracker; a pull request's is always on GitHub. An automation on all projects reads a
 * bare entry against each project's tracker.
 */
export type AuthorsBare = TrackerKind | "each";

/** Where a bare authors entry is a login, for an automation's target and its project's tracker. */
export function authorsBareFor(
  target: "project" | "all_projects",
  tracker: ProjectTracker,
): AuthorsBare {
  if (target === "all_projects") return "each";
  return tracker?.kind ?? "github";
}

/** The entries that aren't a login on the tracker they name (or, bare, where they'd be read). */
export function invalidAuthors(entries: readonly string[], bare: AuthorsBare): string[] {
  return entries.filter((a) =>
    bare === "each"
      ? !isTrackerLogin(a, "github") && !isTrackerLogin(a, "itsaplan")
      : !isTrackerLogin(a, bare),
  );
}

/** The help under the authors filter: what a bare entry means here, and where PR authors live. */
export function authorsHelp(bare: AuthorsBare, event: AutomationEventName): string {
  const pr = event.startsWith("pr.");
  if (bare === "github") return "Only for these GitHub users.";
  if (bare === "each") {
    return pr
      ? "Only for PRs by these GitHub users: write github:octocat (a bare name is a login on each project's tracker)."
      : "Only for these authors. A bare name is a login on each project's tracker; github:octocat or itsaplan:qwenny names one.";
  }
  const name = KIND_LABELS[bare];
  const aName = `${/^[aeiou]/i.test(name) ? "an" : "a"} ${name}`;
  return pr
    ? `Only for PRs by these GitHub users. PRs come from GitHub, so write github:octocat: a bare name is ${aName} username here and never matches a PR.`
    : `Only for issues by these ${name} users. A bare name is ${aName} username; github:octocat is a GitHub login.`;
}

/** The authors filter's placeholder: the bare GitHub form as before, an example elsewhere. */
export function authorsPlaceholder(bare: AuthorsBare, event: AutomationEventName): string {
  if (bare === "github") return "Any (comma-separated)";
  if (event.startsWith("pr.")) return "Any, e.g. github:octocat";
  return bare === "each"
    ? "Any, e.g. octocat, itsaplan:qwenny"
    : `Any, e.g. qwenny, github:octocat`;
}
