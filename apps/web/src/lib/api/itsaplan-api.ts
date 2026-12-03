import {
  ITSAPLAN_RUNNER_OFF,
  type ItsaplanAccount,
  type ItsaplanAgent,
  type ItsaplanAgentsRequest,
  ItsaplanAgentsResponse,
  ItsaplanIntegrationStatus,
  type ItsaplanTestRequest,
  ItsaplanTestResponse,
  type SaveItsaplanRequest,
  SaveItsaplanResponse,
} from "@codeden/contracts";
import { ApiRequestError, type Fetcher } from "./http";

/**
 * Settings → Integrations → itsaplan (`/api/integrations/itsaplan`, FR-ID1). Keys travel only in
 * request bodies; the server never sends one back.
 */
export interface ItsaplanIntegrationApi {
  status(): Promise<ItsaplanIntegrationStatus>;
  /** Who a key belongs to. Leave a field out to use the saved one (`{}` re-tests the saved key). */
  test(req: ItsaplanTestRequest): Promise<ItsaplanAccount>;
  /** A team's AI agents that can have a key, listed with a manager's key (never saved). */
  agents(req: ItsaplanAgentsRequest): Promise<ItsaplanAgent[]>;
  /** Test the key and, when it works (and is the picked agent's), save it. */
  save(req: SaveItsaplanRequest): Promise<SaveItsaplanResponse>;
  /** Remove the saved key; the base URL stays. */
  disconnect(): Promise<ItsaplanIntegrationStatus>;
}

const PATH = "/integrations/itsaplan";

export function httpItsaplanApi(http: Fetcher): ItsaplanIntegrationApi {
  return {
    status: () => http.get(PATH, (v) => ItsaplanIntegrationStatus.parse(v)),
    test: (req) => http.post(`${PATH}/test`, req, (v) => ItsaplanTestResponse.parse(v).account),
    agents: (req) =>
      http.post(`${PATH}/agents`, req, (v) => ItsaplanAgentsResponse.parse(v).agents),
    save: (req) => http.call("PUT", PATH, req, (v) => SaveItsaplanResponse.parse(v)),
    disconnect: () =>
      http.call("DELETE", PATH, undefined, (v) => ItsaplanIntegrationStatus.parse(v)),
  };
}

// ------------------------------------------------------------------ mock (VITE_CODEDEN_MOCK)

const delay = <T>(value: T, ms = 250): Promise<T> =>
  new Promise((resolve) => setTimeout(() => resolve(value), ms));

const MOCK_TEAM = { id: 1, name: "Storefront", ref: "storefront", role: "manager" };
const MOCK_AGENT: ItsaplanAgent = {
  agentId: 7,
  userId: "user-codeden",
  name: "CodeDen",
  username: "codeden",
  teamId: 1,
};

/**
 * The mock client's itsaplan. Keys: `manager-key` (a team manager), `agent-key` (the CodeDen
 * agent), `member-key` (may not list agents); anything else is rejected.
 */
export function mockItsaplanApi(): ItsaplanIntegrationApi {
  let status: ItsaplanIntegrationStatus = {
    baseUrl: null,
    keySet: false,
    keychain: "keyring",
    runner: ITSAPLAN_RUNNER_OFF,
  };
  let savedKey: string | null = null;
  const fail = (status: number, code: string, message: string) =>
    Promise.reject(new ApiRequestError(status, code, message));
  const who = (key: string | undefined): ItsaplanAccount | null => {
    const k = key ?? savedKey;
    if (k === "agent-key") {
      return {
        userId: MOCK_AGENT.userId,
        name: "CodeDen",
        username: "codeden",
        kind: "agent",
        teams: [{ ...MOCK_TEAM, role: "agent" }],
      };
    }
    if (k === "manager-key" || k === "member-key") {
      const role = k === "manager-key" ? "manager" : "member";
      return {
        userId: "user-ada",
        name: "Ada Lovelace",
        username: "ada",
        kind: "user",
        teams: [{ ...MOCK_TEAM, role }],
      };
    }
    return null;
  };
  const test = (req: ItsaplanTestRequest) => {
    if (!req.key && !savedKey)
      return fail(409, "itsaplan_not_connected", "No itsaplan API key is saved: enter one");
    const account = who(req.key);
    if (!account)
      return fail(
        422,
        "itsaplan_unauthorized",
        "itsaplan rejected the API key: it is wrong or was revoked",
      );
    return delay(account);
  };
  return {
    status: () => delay(status),
    test,
    agents: async (req) => {
      const account = await test(req);
      if (account.teams.every((t) => t.role !== "manager" && t.role !== "owner")) {
        return fail(
          403,
          "itsaplan_forbidden",
          "This key may not list the team's AI agents: use a team owner's or manager's key",
        );
      }
      return delay([MOCK_AGENT]);
    },
    save: async (req) => {
      const account = await test(req);
      if (req.agentUserId && account.userId !== req.agentUserId) {
        return fail(
          422,
          "itsaplan_wrong_agent",
          `This key belongs to @${account.username}, not to the agent you picked`,
        );
      }
      savedKey = req.key;
      status = { ...status, baseUrl: req.baseUrl, keySet: true };
      return delay({ ...status, account });
    },
    disconnect: () => {
      savedKey = null;
      status = { ...status, keySet: false };
      return delay(status);
    },
  };
}
