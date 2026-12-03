import { describe, expect, it } from "vitest";
import {
  ITSAPLAN_RUNNER_OFF,
  ItsaplanAgentsRequest,
  ItsaplanAgentsResponse,
  ItsaplanBaseUrl,
  ItsaplanIntegrationStatus,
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
        {
          baseUrl: "https://plan.test/api",
          keySet: true,
          keychain: "keyring",
          runner: {
            state: "endpoint_url",
            detail: "itsaplan: This agent receives its work at its invocation URL",
            since: "2026-12-03T10:00:00.000Z",
          },
          account,
        },
      ],
      [
        ItsaplanIntegrationStatus,
        { baseUrl: null, keySet: false, keychain: "memory", runner: ITSAPLAN_RUNNER_OFF },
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

  it("refuses an unknown runner state", () => {
    const status = {
      baseUrl: null,
      keySet: false,
      keychain: "keyring",
      runner: ITSAPLAN_RUNNER_OFF,
    };
    expect(ItsaplanIntegrationStatus.safeParse(status).success).toBe(true);
    const bad = { ...status, runner: { ...ITSAPLAN_RUNNER_OFF, state: "claiming" } };
    expect(ItsaplanIntegrationStatus.safeParse(bad).success).toBe(false);
  });

  it("trims keys and refuses an empty one", () => {
    expect(ItsaplanTestRequest.parse({ key: "  k  " }).key).toBe("k");
    expect(ItsaplanTestRequest.safeParse({ key: "   " }).success).toBe(false);
  });

  it("settings carry no itsaplan URL by default, and older files still load", () => {
    expect(Settings.parse({}).integrations).toEqual({
      itsaplan: { baseUrl: null, defaultProjectId: null },
    });
    expect(
      Settings.parse({ integrations: { itsaplan: { baseUrl: "https://plan.test/api" } } })
        .integrations.itsaplan.baseUrl,
    ).toBe("https://plan.test/api");
    const withDefault = Settings.parse({ integrations: { itsaplan: { defaultProjectId: "p1" } } });
    expect(Settings.parse(withDefault).integrations.itsaplan.defaultProjectId).toBe("p1");
    expect(
      Settings.safeParse({ integrations: { itsaplan: { baseUrl: "ftp://plan.test" } } }).success,
    ).toBe(false);
  });
});
