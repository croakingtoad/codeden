import { describe, expect, it } from "vitest";
import {
  ItsaplanAgentsRequest,
  ItsaplanAgentsResponse,
  ItsaplanBaseUrl,
  ItsaplanTestRequest,
  ItsaplanTestResponse,
  SaveItsaplanRequest,
  SaveItsaplanResponse,
  Settings,
} from "../src";

const account = {
  userId: "u1",
  name: "Monet",
  username: "monet",
  kind: "agent" as const,
  teams: [{ id: 1, name: "Team", ref: "team", role: "agent" }],
};

describe("itsaplan integration contracts", () => {
  it("round-trips requests and responses", () => {
    const values = [
      [ItsaplanTestRequest, {}],
      [ItsaplanTestRequest, { baseUrl: "https://plan.test/api", key: "k" }],
      [ItsaplanAgentsRequest, { key: "k", teamId: 1 }],
      [SaveItsaplanRequest, { baseUrl: "http://localhost:3000/api", key: "k", agentUserId: "u1" }],
      [ItsaplanTestResponse, { account }],
      [
        ItsaplanAgentsResponse,
        { agents: [{ agentId: 12, userId: "u1", name: "Monet", username: "monet", teamId: 1 }] },
      ],
      [
        SaveItsaplanResponse,
        { baseUrl: "https://plan.test/api", keySet: true, keychain: "keyring", account },
      ],
    ] as const;
    for (const [schema, value] of values) {
      expect(schema.parse(JSON.parse(JSON.stringify(value)))).toEqual(value);
    }
  });

  it("accepts only http and https base URLs", () => {
    expect(ItsaplanBaseUrl.safeParse("https://plan.test/api").success).toBe(true);
    expect(ItsaplanBaseUrl.safeParse("http://127.0.0.1:3000/api").success).toBe(true);
    for (const bad of [
      "ftp://plan.test",
      "file:///etc/passwd",
      "javascript:alert(1)",
      "plan.test",
    ]) {
      expect(ItsaplanBaseUrl.safeParse(bad).success).toBe(false);
    }
  });

  it("trims keys and refuses an empty one", () => {
    expect(ItsaplanTestRequest.parse({ key: "  k  " }).key).toBe("k");
    expect(ItsaplanTestRequest.safeParse({ key: "   " }).success).toBe(false);
  });

  it("settings carry no itsaplan URL by default, and older files still load", () => {
    expect(Settings.parse({}).integrations).toEqual({ itsaplan: { baseUrl: null } });
    expect(
      Settings.parse({ integrations: { itsaplan: { baseUrl: "https://plan.test/api" } } })
        .integrations.itsaplan.baseUrl,
    ).toBe("https://plan.test/api");
    expect(
      Settings.safeParse({ integrations: { itsaplan: { baseUrl: "ftp://plan.test" } } }).success,
    ).toBe(false);
  });
});
