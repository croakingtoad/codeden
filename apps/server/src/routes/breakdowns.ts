import { BreakdownDecisionRequest, type BreakdownResponse } from "@codeden/contracts";
import { Hono } from "hono";
import type { AppServices } from "../services/container";
import { decideBreakdown } from "../services/trackers/breakdown-approval";
import { breakdownRevisions } from "../services/trackers/breakdowns";
import { jsonBody } from "./validate";

/**
 * `/api/projects/:id/breakdowns/:issueKey` (FR-L8): read an issue's breakdown revisions, and
 * decide on the latest from the inbox (approve, ask for changes, edit in the tracker first).
 */
export function projectBreakdownRoutes(s: AppServices) {
  return new Hono()
    .get("/:id/breakdowns/:issueKey", (c) => {
      const project = s.projects.get(c.req.param("id"));
      const issueKey = c.req.param("issueKey");
      return c.json<BreakdownResponse>({
        issueKey,
        revisions: breakdownRevisions(s.db, project.id, issueKey),
      });
    })
    .post("/:id/breakdowns/:issueKey/decision", jsonBody(BreakdownDecisionRequest), async (c) =>
      c.json<BreakdownResponse>(
        await decideBreakdown(s, c.req.param("id"), c.req.param("issueKey"), c.req.valid("json")),
      ),
    );
}
