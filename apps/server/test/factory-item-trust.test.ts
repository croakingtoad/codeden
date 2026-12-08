import { afterEach, describe, expect, it } from "vitest";
import type { NewFactoryItem } from "../src/services/factory/store";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";

let env: FactoryEnv;
afterEach(() => env?.close());

/** A new item's fields, without `trust`. */
const draft = () => ({
  projectId: env.project.id,
  workKey: `issue:${Math.floor(Math.random() * 1_000_000)}`,
  title: "Some work",
  summary: "",
  source: "issue" as const,
  stage: "backlog" as const,
});

/** The item's `trust` as stored in its `factory_items` row (null when the JSON has none). */
function storedTrust(id: string): unknown {
  const row = env.db.client
    .prepare("select json_extract(item, '$.trust') as trust from factory_items where id = ?")
    .get(id) as { trust: unknown };
  return row.trust;
}

describe("a factory item's trust (CDEN-284)", () => {
  it("a new item's trust is exactly what its caller chose", () => {
    env = createFactoryEnv();
    for (const trust of ["untrusted", "admitted", "trusted"] as const) {
      const created = env.factory.data.createItem({ ...draft(), trust });
      expect(created.trust).toBe(trust);
      expect(storedTrust(created.id)).toBe(trust);
      expect(env.factory.data.item(created.id)?.trust).toBe(trust);
    }
  });

  it("a new item without trust is refused, never filled in as trusted", () => {
    env = createFactoryEnv();
    const before = env.factory.data.items(env.project.id).length;
    // @ts-expect-error: `trust` is required for a new item.
    expect(() => env.factory.data.createItem(draft())).toThrow(/must set trust/);
    expect(() =>
      env.factory.data.createItem({ ...draft(), trust: undefined } as unknown as NewFactoryItem),
    ).toThrow(/must set trust/);
    expect(env.factory.data.items(env.project.id)).toHaveLength(before);
  });

  it("an item saved before 0.6, without trust, still reads as trusted", () => {
    env = createFactoryEnv();
    const created = env.factory.data.createItem({ ...draft(), trust: "untrusted" });
    env.db.client
      .prepare("update factory_items set item = json_remove(item, '$.trust') where id = ?")
      .run(created.id);
    expect(storedTrust(created.id)).toBeNull();
    expect(env.factory.data.item(created.id)?.trust).toBe("trusted");
    expect(env.factory.data.items(env.project.id).find((i) => i.id === created.id)?.trust).toBe(
      "trusted",
    );
  });
});
