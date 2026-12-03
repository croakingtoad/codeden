import { type FactoryNeed, type Project, templateNeeds } from "@codeden/contracts";
import { ApiRequestError } from "../http";

/** The factory runs where a template needing both a code host and a tracker would (FR-A3). */
const FACTORY_REQUIRES = { requiresCodeHost: true, requiresTracker: true } as const;

/** What the project lacks to run the software or dark factory, code host first, as the server says. */
export function factoryNeedOf(project: Project | undefined): FactoryNeed | null {
  return project ? templateNeeds(FACTORY_REQUIRES, project) : null;
}

/** As the server does: 409 `code_host_required` or `tracker_required` before a factory mode. */
export function assertFactoryProject(project: Project): void {
  const need = factoryNeedOf(project);
  if (need === "code_host") {
    throw new ApiRequestError(
      409,
      "code_host_required",
      "The software and dark factory need a GitHub code host: connect the project to a GitHub repository",
    );
  }
  if (need === "tracker") {
    throw new ApiRequestError(
      409,
      "tracker_required",
      "The software and dark factory need an issue tracker: choose one in the project's settings",
    );
  }
}
