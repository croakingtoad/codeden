import {
  Artifact,
  Automation,
  type AutomationRun,
  InboxItem,
  type ItemRecord,
  inboxAttempts,
  Project,
  ProjectTracker,
  Session,
  type Thread,
  type Turn,
} from "@codeden/contracts";
import type { TurnRecord } from "../events/reducer/types";
import type {
  artifacts,
  automationRuns,
  automations,
  inboxItems,
  items,
  projects,
  sessions,
  threads,
  turns,
} from "./schema";

/** Mapping between contract entities and projection rows. Rows are validated on the way out. */

type ProjectRow = typeof projects.$inferSelect;
type SessionRow = typeof sessions.$inferSelect;
type InboxRow = typeof inboxItems.$inferSelect;
type RunRow = typeof automationRuns.$inferSelect;
type AutomationRow = typeof automations.$inferSelect;

export function projectToRow(p: Project): ProjectRow {
  return {
    id: p.id,
    kind: p.kind,
    name: p.name,
    slug: p.slug,
    path: p.path,
    // Events written before the flag existed carry none: git, until the next detection.
    isGitRepo: p.isGitRepo ?? true,
    defaultBranch: p.defaultBranch,
    defaultProvider: p.defaultProvider,
    defaultModel: p.defaultModel,
    defaultEffort: p.defaultEffort,
    autonomy: p.autonomy,
    autonomyMode: p.autonomyMode,
    visionPath: p.visionPath,
    factoryLimits: p.factoryLimits,
    killSwitch: p.killSwitch,
    timezone: p.timezone,
    agentCiEnv: p.agentCiEnv,
    // Events written before the setting existed carry none: those projects run locally.
    executionBackend: p.execution?.backend ?? "local",
    pinned: p.pinned,
    sortOrder: p.sortOrder,
    github: p.kind === "github" ? p.github : null,
    // JSON, so a project with no tracker ("null") differs from one that doesn't say (NULL: the
    // default for its kind), like events written before trackers were pluggable.
    tracker: p.tracker === undefined ? null : JSON.stringify(p.tracker),
    remoteWarning: p.remoteWarning ?? null,
    createdAt: p.createdAt,
    updatedAt: p.updatedAt,
    archivedAt: p.archivedAt,
  };
}

/**
 * The tracker a project row stores; rows written before the column have the default for their
 * kind (GitHub Issues for a GitHub project, none for a local one).
 */
export function rowTracker(r: Pick<ProjectRow, "kind" | "tracker">): ProjectTracker {
  if (r.tracker !== null) return ProjectTracker.parse(JSON.parse(r.tracker));
  return r.kind === "github" ? { kind: "github" } : null;
}

export function rowToProject(r: ProjectRow): Project {
  const { github, factoryLimits, remoteWarning, executionBackend, tracker: _tracker, ...rest } = r;
  return Project.parse({
    ...rest,
    tracker: rowTracker(r),
    execution: { backend: executionBackend },
    factoryLimits: factoryLimits ?? undefined,
    ...(r.kind === "github" ? { github } : {}),
    ...(remoteWarning ? { remoteWarning } : {}),
  });
}

/** Session columns only; `usage` and `startMeta` are written separately. */
export function sessionToRow(s: Session): Omit<SessionRow, "usage" | "startMeta"> {
  return {
    ...s,
    planMode: s.planMode ?? false,
    checks: s.checks ?? null,
    result: s.result ?? null,
    archivedAt: s.archivedAt ?? null,
    worktreeRemovedAt: s.worktreeRemovedAt ?? null,
    forkedFrom: s.forkedFrom ?? null,
    startError: s.startError ?? null,
    mcpServers: s.mcpServers ?? null,
  };
}

export function rowToSession(r: SessionRow): Session {
  return Session.parse(r);
}

export function inboxToRow(i: InboxItem): InboxRow {
  return { ...i, attempts: inboxAttempts(i) };
}

export function rowToInbox(r: InboxRow): InboxItem {
  return InboxItem.parse(r);
}

export function automationToRow(a: Automation): AutomationRow {
  return {
    ...a,
    workKey: a.workKey ?? null,
    createdBy: a.createdBy ?? null,
    approvedAutonomy: a.approvedAutonomy ?? null,
  };
}

export function rowToAutomation(r: AutomationRow): Automation {
  const { workKey, createdBy, approvedAutonomy, ...rest } = r;
  return Automation.parse({
    ...rest,
    ...(workKey === null ? {} : { workKey }),
    ...(createdBy === null ? {} : { createdBy }),
    ...(approvedAutonomy === null ? {} : { approvedAutonomy }),
  });
}

export function runToRow(run: AutomationRun): RunRow {
  return { ...run, issueNumber: run.issueNumber ?? null };
}

export function rowToThread(r: typeof threads.$inferSelect): Thread {
  return r;
}

export function rowToTurn(r: typeof turns.$inferSelect): Turn {
  const { usage: _usage, ...turn } = r;
  return { ...turn, status: r.status as Turn["status"] };
}

export function rowToTurnRecord(r: typeof turns.$inferSelect): TurnRecord {
  return { ...r, status: r.status as Turn["status"] };
}

export function rowToItemRecord(r: typeof items.$inferSelect): ItemRecord {
  return {
    sessionId: r.sessionId,
    threadId: r.threadId,
    turnId: r.turnId,
    position: r.position,
    item: r.data,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

export function rowToArtifact(r: typeof artifacts.$inferSelect): Artifact {
  return Artifact.parse(r);
}
