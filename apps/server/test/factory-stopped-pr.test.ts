import { describe, expect, it } from "vitest";
import { assertMayRetry } from "../src/mcp/tools/pm/issue-trust";

/** `factory_retry_item` (#259): work from an untrusted author is retried only at the user's request. */
describe("factory_retry_item and trust", () => {
  const services = (humanLed: boolean) =>
    ({
      orchestration: { loops: { humanLed: () => humanLed } },
      factory: { isUnattended: () => true },
    }) as unknown as Parameters<typeof assertMayRetry>[0];
  const caller = { caller: "mcp" as const, sessionId: "pm" };

  it("lets the PM retry trusted work on its own, and work from an untrusted author only at the user's request", () => {
    expect(() => assertMayRetry(services(false), caller, { trust: "trusted" })).not.toThrow();
    expect(() => assertMayRetry(services(false), caller, { trust: "admitted" })).toThrow(
      /Not retried: .*author isn't trusted/,
    );
    expect(() => assertMayRetry(services(true), caller, { trust: "admitted" })).not.toThrow();
  });
});
