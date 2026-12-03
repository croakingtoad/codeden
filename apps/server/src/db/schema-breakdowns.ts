import type { BreakdownChild } from "@codeden/contracts";
import { integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

/**
 * Breakdown proposals (FR-L7, assumption A2): one row per revision of an issue's proposed
 * children. Projected from `breakdown.proposed` in the same transaction, so it can be rebuilt
 * from the log; a new revision never replaces an earlier one.
 */
export const breakdownProposals = sqliteTable(
  "breakdown_proposals",
  {
    projectId: text("project_id").notNull(),
    issueKey: text("issue_key").notNull(),
    revision: integer("revision").notNull(),
    issueNumber: integer("issue_number").notNull(),
    children: text("children", { mode: "json" }).$type<BreakdownChild[]>().notNull(),
    proposedAt: text("proposed_at").notNull(),
  },
  (t) => [primaryKey({ columns: [t.projectId, t.issueKey, t.revision] })],
);
