import { type FactoryItem, factoryTimeStep } from "@codeden/contracts";
import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import type { Db } from "../../db/client";
import { events } from "../../db/schema-core";
import { factoryItemSteps } from "../../db/schema-factory";
import type { Tx } from "../../events/projection-db";

/**
 * Each work item's stays in its steps (`factory_item_steps`, read by the Time per step report,
 * `step-times.ts`). Projected from `factory.item.updated` in the event's transaction: an event
 * that puts the item in another step (`factoryTimeStep`) closes the stay it was in at the event's
 * time and opens one in the new step; any other event changes nothing (but the pipeline, which
 * a person may correct while the item waits). Every step is recorded, the untimed ones too, so
 * an item's history is complete and the table is never empty once an item exists.
 */
export function applyStepSpan(tx: Tx, item: FactoryItem, at: string): void {
  // Items written before 0.6 lack the pipeline fields; read absent as none.
  const step = factoryTimeStep({
    ...item,
    type: item.type ?? null,
    investigation: item.investigation ?? null,
    checks: item.checks ?? [],
    attempts: item.attempts ?? 0,
  });
  const open = tx
    .select()
    .from(factoryItemSteps)
    .where(and(eq(factoryItemSteps.itemId, item.id), isNull(factoryItemSteps.leftAt)))
    .get();
  const type = item.type ?? null;
  if (open?.step === step) {
    if (open.type !== type) {
      tx.update(factoryItemSteps).set({ type }).where(eq(factoryItemSteps.id, open.id)).run();
    }
    return;
  }
  if (open) {
    tx.update(factoryItemSteps).set({ leftAt: at }).where(eq(factoryItemSteps.id, open.id)).run();
  }
  tx.insert(factoryItemSteps)
    .values({ itemId: item.id, projectId: item.projectId, type, step, enteredAt: at })
    .run();
}

/** Item events read per batch while filling the table from the log. */
const BATCH = 1_000;

/**
 * Fill `factory_item_steps` from the log once, on the first start after the upgrade that added
 * it: when it is empty while the log holds item events, every `factory.item.updated` is replayed
 * in order, in one transaction. Run before anything can append (`openDatabase`), so no live event
 * comes first; afterwards the table is never empty again and this does nothing. Returns the
 * number of events replayed.
 */
export function fillStepSpans(db: Db): number {
  // A database migrated only part of the way (an explicit migrations folder) has no table yet.
  const table = db.get<{ name: string }>(
    sql`select name from sqlite_master where type = 'table' and name = 'factory_item_steps'`,
  );
  if (!table) return 0;
  const filled = db.select({ id: factoryItemSteps.id }).from(factoryItemSteps).limit(1).get();
  if (filled) return 0;
  const any = db
    .select({ seq: events.seq })
    .from(events)
    .where(eq(events.type, "factory.item.updated"))
    .limit(1)
    .get();
  if (!any) return 0;
  let replayed = 0;
  db.transaction((tx) => {
    let after = 0;
    for (;;) {
      const batch = tx
        .select({ seq: events.seq, ts: events.ts, payload: events.payload })
        .from(events)
        .where(and(eq(events.type, "factory.item.updated"), gt(events.seq, after)))
        .orderBy(asc(events.seq))
        .limit(BATCH)
        .all();
      for (const e of batch) {
        const item = (e.payload as { item?: FactoryItem }).item;
        if (item?.id && item.projectId) applyStepSpan(tx, item, e.ts);
        replayed++;
      }
      const last = batch.at(-1);
      if (!last || batch.length < BATCH) break;
      after = last.seq;
    }
  });
  return replayed;
}
