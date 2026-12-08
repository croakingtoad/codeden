import { MCP_SERVER_ERROR_MAX } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { toMcpServerStates } from "../src/claude/mcp-status";

describe("Claude MCP server states", () => {
  it("masks secrets in errors, clips them, and skips unknown or nameless entries", () => {
    const states = toMcpServerStates([
      {
        name: "api",
        status: "failed",
        error: `HTTP 401 with Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123456789ABCD ${"x".repeat(500)}`,
      },
      { name: "", status: "connected" },
      { name: "weird", status: "exploded" },
      { name: "api", status: "connected" },
      "not a server",
    ]);
    expect(states).toHaveLength(1);
    expect(states[0]?.error).not.toContain("abcdefghijklmnopqrstuvwxyz0123456789ABCD");
    expect(states[0]?.error?.length).toBe(MCP_SERVER_ERROR_MAX);
    expect(toMcpServerStates(undefined)).toEqual([]);
  });
});
