import { type BreakdownDecisionRequest, BreakdownResponse } from "@codeden/contracts";
import type { Fetcher } from "./http";

/**
 * An epic's breakdown (FR-L8): the revisions the PM proposed, and a person's decision on the
 * latest one from its inbox card.
 */
export interface BreakdownsApi {
  /** Every revision, oldest first: the last is the one to decide. */
  get(projectId: string, issueKey: string): Promise<BreakdownResponse>;
  /**
   * Decide on the latest revision (`req.revision`). Refused with 409 `breakdown_changed` when a
   * newer revision exists, 409 `breakdown_not_pending` when it was decided already, and 400 on a
   * tracker without subtasks (GitHub).
   */
  decide(
    projectId: string,
    issueKey: string,
    req: BreakdownDecisionRequest,
  ): Promise<BreakdownResponse>;
}

const enc = encodeURIComponent;
const path = (projectId: string, issueKey: string) =>
  `/projects/${enc(projectId)}/breakdowns/${enc(issueKey)}`;

export function httpBreakdownsApi(http: Fetcher): BreakdownsApi {
  return {
    get: (projectId, issueKey) =>
      http.get(path(projectId, issueKey), (v) => BreakdownResponse.parse(v)),
    decide: (projectId, issueKey, req) =>
      http.call("POST", `${path(projectId, issueKey)}/decision`, req, (v) =>
        BreakdownResponse.parse(v),
      ),
  };
}
