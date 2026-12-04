import type {
  BreakdownDecision,
  BreakdownDecisionRequest,
  BreakdownResponse,
  BreakdownRevision,
  InboxItem,
} from "@codeden/contracts";
import type { CodeDenClient } from "../client";
import { ApiRequestError } from "../http";
import { breakdownRevisions } from "./fixtures/breakdowns";
import type { MockWorld } from "./world";

/** The breakdown's inbox item, as the server names it: one per issue. */
export const breakdownInboxId = (projectId: string, issueKey: string) =>
  `inbox:breakdown:${projectId}:${issueKey}`;

/** What the latest revision's decision allows next, as on the server. */
const NEXT: Record<BreakdownDecision["state"] | "none", BreakdownDecisionRequest["decision"][]> = {
  none: ["approve", "request_changes", "edit_in_tracker"],
  editing: ["approve", "request_changes", "edited"],
  approved: [],
  changes_requested: [],
  edited: [],
};

/**
 * The mock client's breakdowns (FR-L8): the server's checks and inbox changes, without a PM.
 * Asking for changes or finishing an edit closes the item; no new revision follows here.
 */
export function mockBreakdownsApi(world: MockWorld): Pick<CodeDenClient, "breakdowns"> {
  const store = new Map<string, BreakdownRevision[]>();
  for (const r of breakdownRevisions) {
    const key = `${r.projectId}:${r.issueKey}`;
    store.set(key, [...(store.get(key) ?? []), structuredClone(r)]);
  }
  const revisionsOf = (projectId: string, issueKey: string) =>
    store.get(`${projectId}:${issueKey}`) ?? [];
  const answer = (projectId: string, issueKey: string) =>
    new Promise<BreakdownResponse>((resolve) =>
      setTimeout(
        () =>
          resolve({
            issueKey,
            revisions: structuredClone(revisionsOf(projectId, issueKey)),
            applying: false,
          }),
        150,
      ),
    );
  const updateInbox = (id: string, patch: Partial<InboxItem>) => {
    const item = world.snapshot.inbox.find((i) => i.id === id);
    if (!item) return;
    const next = { ...item, ...patch, updatedAt: new Date().toISOString() };
    world.emitDomain({ type: "inbox.updated", sessionId: null, payload: { item: next } });
  };
  const close = (id: string, note: string) =>
    updateInbox(id, {
      status: "resolved",
      resolvedAt: new Date().toISOString(),
      resolution: { note },
    });

  return {
    breakdowns: {
      get: (projectId, issueKey) => answer(projectId, issueKey),
      async decide(projectId, issueKey, req) {
        const latest = revisionsOf(projectId, issueKey).at(-1);
        if (!latest) {
          throw new ApiRequestError(404, "breakdown_not_found", `No breakdown for ${issueKey}`);
        }
        if (req.revision !== latest.revision) {
          throw new ApiRequestError(
            409,
            "breakdown_changed",
            `The breakdown of ${issueKey} changed since it was shown: read revision ${latest.revision}, then decide again`,
          );
        }
        if (!NEXT[latest.decision?.state ?? "none"].includes(req.decision)) {
          throw new ApiRequestError(
            409,
            "breakdown_not_pending",
            `Revision ${latest.revision} of ${issueKey}'s breakdown is ${latest.decision?.state}; it can't be ${req.decision}`,
          );
        }
        const at = new Date().toISOString();
        const id = breakdownInboxId(projectId, issueKey);
        const record = (state: BreakdownDecision["state"], feedback: string | null = null) => {
          latest.decision = { state, by: "user", at, feedback, createdKeys: [] };
        };
        switch (req.decision) {
          case "approve": {
            record("approved");
            const [prefix] = issueKey.split("-");
            latest.decision = {
              ...(latest.decision as BreakdownDecision),
              createdKeys: latest.children.map((_, i) => `${prefix}-${latest.issueNumber + i + 1}`),
            };
            close(id, "Approved");
            break;
          }
          case "request_changes":
            record("changes_requested", req.feedback);
            close(id, "Changes requested");
            break;
          case "edit_in_tracker":
            record("editing");
            updateInbox(id, { title: `Editing in the tracker first: ${issueKey}` });
            break;
          case "edited":
            record("edited");
            close(id, "Edited in the tracker");
            break;
        }
        return answer(projectId, issueKey);
      },
    },
  };
}
