import {
  type FactoryItem,
  type FactoryItemStepTimes,
  type FactoryStepTimes,
  type StepTimeRange,
  TIMED_STEPS,
} from "@codeden/contracts";
import { and, asc, eq, gt, inArray, isNull, or, type SQL } from "drizzle-orm";
import type { Db } from "../../db/client";
import { sessions, turns } from "../../db/schema-core";
import { factoryItemSteps } from "../../db/schema-factory";
import { type Interval, itemStepTimes, rangeStart, type StepSpan, stepTimes } from "./step-times";
import type { FactoryStore } from "./store";

/**
 * The reads behind Time per step (`step-times.ts`): the items' stays in their timed steps and
 * their sessions' turns. On demand only (the factory panel's card while it is open, an item page).
 */

/** Session ids per turns query, so no query has too many parameters. */
const ID_CHUNK = 500;

export interface StepTimesDeps {
  db: Db;
  store: Pick<FactoryStore, "items">;
  now: () => Date;
}

/** The stays in timed steps that match `where`, oldest first. */
function readSpans(db: Db, where: SQL | undefined): StepSpan[] {
  return db
    .select({
      itemId: factoryItemSteps.itemId,
      type: factoryItemSteps.type,
      step: factoryItemSteps.step,
      enteredAt: factoryItemSteps.enteredAt,
      leftAt: factoryItemSteps.leftAt,
    })
    .from(factoryItemSteps)
    .where(and(inArray(factoryItemSteps.step, [...TIMED_STEPS]), where))
    .orderBy(asc(factoryItemSteps.id))
    .all();
}

/** Every session that worked on the item (`sessionIds`; the builder and reviewer for older items). */
function sessionsOf(item: FactoryItem): string[] {
  const ids = [
    ...(item.sessionIds ?? []),
    item.builderSessionId,
    item.reviewerSessionId,
    ...(item.earlierSessionIds ?? []),
  ];
  return [...new Set(ids.filter((id): id is string => Boolean(id)))];
}

/**
 * The turns of `sessionIds` on their main thread (a subagent's turns run inside one of those, so
 * they aren't counted again) that ended after `since`, by session. A running turn ends now; one
 * left without an end (its runner went away) doesn't count.
 */
function readTurns(
  db: Db,
  sessionIds: readonly string[],
  since: string | null,
  now: number,
): Map<string, Interval[]> {
  const out = new Map<string, Interval[]>();
  const all = [...new Set(sessionIds)];
  for (let i = 0; i < all.length; i += ID_CHUNK) {
    const rows = db
      .select({
        sessionId: turns.sessionId,
        status: turns.status,
        startedAt: turns.startedAt,
        completedAt: turns.completedAt,
      })
      .from(turns)
      .innerJoin(sessions, eq(sessions.id, turns.sessionId))
      .where(
        and(
          inArray(turns.sessionId, all.slice(i, i + ID_CHUNK)),
          or(isNull(sessions.rootThreadId), eq(turns.threadId, sessions.rootThreadId)),
          since === null ? undefined : or(isNull(turns.completedAt), gt(turns.completedAt, since)),
        ),
      )
      .all();
    for (const r of rows) {
      const end = r.completedAt ? Date.parse(r.completedAt) : r.status === "running" ? now : null;
      if (end === null) continue;
      const list = out.get(r.sessionId) ?? [];
      list.push({ start: Date.parse(r.startedAt), end });
      out.set(r.sessionId, list);
    }
  }
  return out;
}

/** The turns of each item's sessions, for `stepTimes`. */
function turnsByItem(
  db: Db,
  items: readonly FactoryItem[],
  since: string | null,
  now: number,
): (itemId: string) => Interval[] {
  const sessionsByItem = new Map(items.map((i) => [i.id, sessionsOf(i)]));
  const bySession = readTurns(db, [...sessionsByItem.values()].flat(), since, now);
  return (itemId) => (sessionsByItem.get(itemId) ?? []).flatMap((s) => bySession.get(s) ?? []);
}

/** `GET /api/projects/:id/factory/step-times`: the project's time per step over `range`. */
export function buildStepTimes(
  deps: StepTimesDeps,
  projectId: string,
  range: StepTimeRange,
): FactoryStepTimes {
  const now = deps.now();
  const since = rangeStart(range, now)?.toISOString() ?? null;
  const spans = readSpans(
    deps.db,
    and(
      eq(factoryItemSteps.projectId, projectId),
      since === null
        ? undefined
        : or(isNull(factoryItemSteps.leftAt), gt(factoryItemSteps.leftAt, since)),
    ),
  );
  const ids = new Set(spans.map((s) => s.itemId));
  const items = deps.store.items(projectId).filter((i) => ids.has(i.id));
  return stepTimes(projectId, spans, turnsByItem(deps.db, items, since, now.getTime()), now, range);
}

/** `GET /api/projects/:id/factory/items/:itemId/step-times`: where one item's time went. */
export function buildItemStepTimes(deps: StepTimesDeps, item: FactoryItem): FactoryItemStepTimes {
  const now = deps.now();
  const spans = readSpans(deps.db, eq(factoryItemSteps.itemId, item.id));
  const turnsOf = turnsByItem(deps.db, [item], null, now.getTime());
  return itemStepTimes(item.id, item.type ?? null, spans, turnsOf(item.id), now);
}
