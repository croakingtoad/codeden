import {
  ITSAPLAN_RUNNER_OFF,
  type ItsaplanAccount,
  type ItsaplanIntegrationStatus,
} from "@codeden/contracts";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ItsaplanSettings } from "@/components/settings/sections-itsaplan";
import { ApiRequestError } from "@/lib/api/http";
import type { ItsaplanIntegrationApi } from "@/lib/api/itsaplan-api";
import { createMockClient } from "@/lib/api/mock";
import {
  baseUrlProblem,
  defaultTeamId,
  describeItsaplanError,
  keychainLabel,
} from "@/lib/itsaplan-integration";
import { renderWithClient } from "./utils";

const err = (status: number, code: string, message = `server says ${code}`) =>
  new ApiRequestError(status, code, message);

describe("baseUrlProblem", () => {
  it("accepts http and https URLs and stays quiet while empty", () => {
    expect(baseUrlProblem("")).toBeNull();
    expect(baseUrlProblem("   ")).toBeNull();
    expect(baseUrlProblem("https://plan.example.com/api")).toBeNull();
    expect(baseUrlProblem(" http://localhost:4000/api ")).toBeNull();
  });

  it("rejects other schemes and text that is not a URL", () => {
    for (const bad of [
      "ftp://plan.example.com",
      "javascript:alert(1)",
      "plan.example.com",
      "https//x",
    ]) {
      expect(baseUrlProblem(bad), bad).toMatch(/http:\/\/ or https:\/\//);
    }
  });
});

describe("describeItsaplanError", () => {
  it("gives every server error its own title", () => {
    const codes: Array<[number, string]> = [
      [400, "itsaplan_invalid_url"],
      [400, "itsaplan_key_required"],
      [422, "itsaplan_unauthorized"],
      [403, "itsaplan_forbidden"],
      [422, "itsaplan_wrong_agent"],
      [502, "itsaplan_unreachable"],
      [404, "itsaplan_not_found"],
      [503, "itsaplan_rate_limited"],
      [409, "itsaplan_not_connected"],
    ];
    const titles = codes.map(([s, c]) => describeItsaplanError(err(s, c)).title);
    expect(new Set(titles).size).toBe(codes.length);
    expect(titles).not.toContain("Something went wrong");
  });

  it("puts each error next to the input it is about", () => {
    expect(describeItsaplanError(err(400, "itsaplan_invalid_url")).field).toBe("baseUrl");
    expect(describeItsaplanError(err(404, "itsaplan_not_found")).field).toBe("baseUrl");
    expect(describeItsaplanError(err(422, "itsaplan_unauthorized")).field).toBe("key");
    expect(describeItsaplanError(err(422, "itsaplan_unauthorized"), "agentKey").field).toBe(
      "agentKey",
    );
    expect(describeItsaplanError(err(422, "itsaplan_wrong_agent")).field).toBe("agentKey");
    expect(describeItsaplanError(err(502, "itsaplan_unreachable")).field).toBe("form");
  });

  it("keeps the server's precise message and explains a rejected key itself", () => {
    expect(
      describeItsaplanError(err(422, "itsaplan_wrong_agent", "This key belongs to @ada")).detail,
    ).toBe("This key belongs to @ada");
    expect(describeItsaplanError(err(422, "itsaplan_unauthorized")).detail).toMatch(
      /wrong or was revoked/,
    );
  });

  it("adds what to do to an unreachable itsaplan and a rate limit", () => {
    expect(describeItsaplanError(err(502, "itsaplan_unreachable", "fetch failed")).detail).toBe(
      "fetch failed. Check the base URL, and that itsaplan is up and reachable from this computer.",
    );
    expect(describeItsaplanError(err(503, "itsaplan_rate_limited", "Limit reached.")).detail).toBe(
      "Limit reached. Wait a minute, then try again.",
    );
  });

  it("falls back for unknown failures without losing the message", () => {
    const view = describeItsaplanError(new Error("boom"));
    expect(view).toMatchObject({ code: "unknown", title: "Something went wrong", detail: "boom" });
  });
});

const person: ItsaplanAccount = {
  userId: "user-ada",
  name: "Ada Lovelace",
  username: "ada",
  kind: "user",
  teams: [
    { id: 1, name: "Ops", ref: "ops", role: "member" },
    { id: 2, name: "Storefront", ref: "storefront", role: "manager" },
  ],
};

describe("defaultTeamId and keychainLabel", () => {
  it("preselects the first team the key manages", () => {
    expect(defaultTeamId(person)).toBe(2);
    expect(defaultTeamId({ ...person, teams: person.teams.slice(0, 1) })).toBe(1);
    expect(defaultTeamId({ ...person, teams: [] })).toBeNull();
  });

  it("says when the key only lives in memory", () => {
    expect(keychainLabel("keyring")).toMatch(/OS keychain/);
    expect(keychainLabel("memory")).toMatch(/memory only/);
  });
});

function fakeItsaplan(over: Partial<ItsaplanIntegrationApi> = {}) {
  let status: ItsaplanIntegrationStatus = {
    baseUrl: null,
    keySet: false,
    keychain: "keyring",
    runner: ITSAPLAN_RUNNER_OFF,
  };
  const api: ItsaplanIntegrationApi = {
    status: vi.fn(async () => status),
    test: vi.fn(async () => person),
    agents: vi.fn(async () => [
      { agentId: 7, userId: "user-codeden", name: "CodeDen", username: "codeden", teamId: 2 },
    ]),
    save: vi.fn(async (req) => {
      status = {
        baseUrl: req.baseUrl,
        keySet: true,
        keychain: "keyring",
        runner: ITSAPLAN_RUNNER_OFF,
      };
      return {
        ...status,
        account: {
          ...person,
          userId: "user-codeden",
          name: "CodeDen",
          username: "codeden",
          kind: "agent" as const,
        },
      };
    }),
    disconnect: vi.fn(async () => {
      status = { ...status, keySet: false };
      return status;
    }),
    ...over,
  };
  return api;
}

function renderScreen(api: ItsaplanIntegrationApi) {
  const client = { ...createMockClient(), itsaplan: api };
  return renderWithClient(<ItsaplanSettings />, client);
}

const fill = (label: string | RegExp, value: string) =>
  fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe("ItsaplanSettings", () => {
  it("checks the URL as typed and only tests a valid URL with a key", async () => {
    renderScreen(fakeItsaplan());
    expect(await screen.findByText("Not connected")).toBeTruthy();
    const testButton = screen.getByRole("button", { name: /Test connection/ });
    fill("Base URL", "ftp://plan.example.com");
    fill("API key", "k");
    expect(screen.getByRole("alert").textContent).toMatch(/http:\/\/ or https:\/\//);
    expect((testButton as HTMLButtonElement).disabled).toBe(true);
    fill("Base URL", "https://plan.example.com/api");
    expect(screen.queryByRole("alert")).toBeNull();
    expect((testButton as HTMLButtonElement).disabled).toBe(false);
  });

  it("tests a manager key, lists agents, and saves the picked agent's own key", async () => {
    const api = fakeItsaplan();
    renderScreen(api);
    fill("Base URL", "https://plan.example.com/api");
    fill("API key", "manager-key");
    fireEvent.click(screen.getByRole("button", { name: /Test connection/ }));
    const card = await screen.findByTestId("itsaplan-account");
    expect(card.textContent).toMatch(/Ada Lovelace.*@ada.*Person/);
    expect(card.textContent).toMatch(/Storefront \(manager\)/);

    fireEvent.click(screen.getByRole("button", { name: /List agents/ }));
    await waitFor(() =>
      expect(api.agents).toHaveBeenCalledWith({
        baseUrl: "https://plan.example.com/api",
        key: "manager-key",
        teamId: 2,
      }),
    );
    fireEvent.click(await screen.findByRole("radio"));
    fill("@codeden's API key", "agent-key");
    fireEvent.click(screen.getByRole("button", { name: /Test and save/ }));
    await waitFor(() =>
      expect(api.save).toHaveBeenCalledWith({
        baseUrl: "https://plan.example.com/api",
        key: "agent-key",
        agentUserId: "user-codeden",
      }),
    );
    const connection = await screen.findByTestId("itsaplan-connection");
    await waitFor(() => expect(connection.textContent).toMatch(/Connected/));
    expect(screen.getByText(/working as CodeDen \(@codeden\)/)).toBeTruthy();
    // The key is never shown back.
    expect((screen.getByLabelText("API key") as HTMLInputElement).value).toBe("");
  });

  it("shows a wrong agent's key under the agent key", async () => {
    const api = fakeItsaplan({
      save: vi.fn(async () => {
        throw err(
          422,
          "itsaplan_wrong_agent",
          "This key belongs to @ada, not to the agent you picked",
        );
      }),
    });
    renderScreen(api);
    fill("Base URL", "https://plan.example.com/api");
    fill("API key", "manager-key");
    fireEvent.click(screen.getByRole("button", { name: /Test connection/ }));
    fireEvent.click(await screen.findByRole("button", { name: /List agents/ }));
    fireEvent.click(await screen.findByRole("radio"));
    fill("@codeden's API key", "other-key");
    fireEvent.click(screen.getByRole("button", { name: /Test and save/ }));
    const picker = screen.getByTestId("itsaplan-agent-picker");
    const alert = await within(picker).findByRole("alert");
    expect(alert.getAttribute("data-error-code")).toBe("itsaplan_wrong_agent");
    expect(alert.textContent).toMatch(/Not the picked agent's key.*belongs to @ada/);
  });

  it("shows a rejected key and an unreachable itsaplan as different errors", async () => {
    const test = vi
      .fn()
      .mockRejectedValueOnce(err(422, "itsaplan_unauthorized"))
      .mockRejectedValueOnce(err(502, "itsaplan_unreachable", "itsaplan did not answer in time"));
    renderScreen(fakeItsaplan({ test }));
    fill("Base URL", "https://plan.example.com/api");
    fill("API key", "bad");
    fireEvent.click(screen.getByRole("button", { name: /Test connection/ }));
    const first = await screen.findByRole("alert");
    expect(first.getAttribute("data-error-code")).toBe("itsaplan_unauthorized");
    expect(first.textContent).toMatch(/Key rejected/);
    fireEvent.click(screen.getByRole("button", { name: /Test connection/ }));
    await waitFor(() =>
      expect(screen.getByRole("alert").getAttribute("data-error-code")).toBe(
        "itsaplan_unreachable",
      ),
    );
    expect(screen.getByRole("alert").textContent).toMatch(/Can't reach itsaplan.*did not answer/);
  });

  it("explains when the key may not list agents", async () => {
    renderScreen(
      fakeItsaplan({
        agents: vi.fn(async () => {
          throw err(403, "itsaplan_forbidden", "This key may not list the team's AI agents");
        }),
      }),
    );
    fill("Base URL", "https://plan.example.com/api");
    fill("API key", "member-key");
    fireEvent.click(screen.getByRole("button", { name: /Test connection/ }));
    fireEvent.click(await screen.findByRole("button", { name: /List agents/ }));
    expect((await screen.findByRole("alert")).textContent).toMatch(/may not list agents/);
  });

  it("saves an agent's own key directly and disconnects", async () => {
    const agent: ItsaplanAccount = {
      ...person,
      userId: "user-codeden",
      name: "CodeDen",
      username: "codeden",
      kind: "agent",
    };
    const api = fakeItsaplan({ test: vi.fn(async () => agent) });
    renderScreen(api);
    fill("Base URL", "https://plan.example.com/api");
    fill("API key", "agent-key");
    fireEvent.click(screen.getByRole("button", { name: /Test connection/ }));
    fireEvent.click(await screen.findByRole("button", { name: /Save and work as CodeDen/ }));
    await waitFor(() =>
      expect(api.save).toHaveBeenCalledWith({
        baseUrl: "https://plan.example.com/api",
        key: "agent-key",
      }),
    );
    fireEvent.click(await screen.findByRole("button", { name: /Disconnect/ }));
    await waitFor(() => expect(api.disconnect).toHaveBeenCalled());
    expect(await screen.findByText("Not connected")).toBeTruthy();
  });
});
