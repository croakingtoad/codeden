import { z } from "zod";

/**
 * Settings → Integrations → itsaplan (FR-ID1): the base URL, the connection test, the team's AI
 * agents and saving an agent's key. The API key goes only to the OS keychain (`itsaplan.token`)
 * and is never returned.
 */

/** An itsaplan API base URL, e.g. `https://plan.example.com/api`: http or https only. */
export const ItsaplanBaseUrl = z.url({
  protocol: /^https?$/,
  error: "Enter an http:// or https:// URL",
});
export type ItsaplanBaseUrl = z.infer<typeof ItsaplanBaseUrl>;

const ApiKey = z.string().trim().min(1).max(10_000);

/** A team the key's account belongs to, with its standing there. */
export const ItsaplanTeam = z.object({
  id: z.int(),
  name: z.string(),
  ref: z.string(),
  /** `owner`, `manager`, `member` or `agent`; only owners and managers can usually list agents. */
  role: z.string(),
});
export type ItsaplanTeam = z.infer<typeof ItsaplanTeam>;

/** Who an API key belongs to (itsaplan's `GET /me`, plus its teams). */
export const ItsaplanAccount = z.object({
  userId: z.string(),
  name: z.string(),
  /** The @-mention handle; itsaplan may have none for a person. */
  username: z.string().nullable(),
  kind: z.enum(["agent", "user"]),
  teams: z.array(ItsaplanTeam),
});
export type ItsaplanAccount = z.infer<typeof ItsaplanAccount>;

/**
 * The runner claim loop (FR-R1): whether CodeDen pulls the mapped agent's runs with
 * `POST /agent-runs/claim`.
 * - `off`: no itsaplan project maps an agent (or itsaplan sync is off), so nothing is claimed.
 * - `polling`: claimed on every sync tick.
 * - `endpoint_url`: itsaplan refused the claim (409) because the agent has an endpoint
 *   (invocation) URL, so itsaplan sends the agent's runs there instead. CodeDen stops claiming
 *   until the itsaplan connection is saved again in Settings.
 */
export const ItsaplanRunnerState = z.enum(["off", "polling", "endpoint_url"]);
export type ItsaplanRunnerState = z.infer<typeof ItsaplanRunnerState>;

export const ItsaplanRunnerStatus = z.object({
  state: ItsaplanRunnerState,
  /** `endpoint_url`: itsaplan's refusal. `polling`: why the last claim failed, null when it worked. */
  detail: z.string().nullable(),
  /** When `state` began (ISO time); null for `off`. */
  since: z.string().nullable(),
});
export type ItsaplanRunnerStatus = z.infer<typeof ItsaplanRunnerStatus>;

export const ITSAPLAN_RUNNER_OFF: ItsaplanRunnerStatus = {
  state: "off",
  detail: null,
  since: null,
};

/** `GET /api/integrations/itsaplan`. */
export const ItsaplanIntegrationStatus = z.object({
  baseUrl: ItsaplanBaseUrl.nullable(),
  /** Whether a key is in the keychain (its value is never returned). */
  keySet: z.boolean(),
  /** `memory` when the OS keychain is unavailable: the key then lasts until the server stops. */
  keychain: z.enum(["keyring", "memory"]),
  /** The runner claim loop (FR-R1). */
  runner: ItsaplanRunnerStatus,
});
export type ItsaplanIntegrationStatus = z.infer<typeof ItsaplanIntegrationStatus>;

/**
 * `POST /api/integrations/itsaplan/test`: test a key. Either field left out means the saved one,
 * so `{}` re-tests the saved connection.
 */
export const ItsaplanTestRequest = z.object({
  baseUrl: ItsaplanBaseUrl.optional(),
  key: ApiKey.optional(),
});
export type ItsaplanTestRequest = z.infer<typeof ItsaplanTestRequest>;

export const ItsaplanTestResponse = z.object({ account: ItsaplanAccount });
export type ItsaplanTestResponse = z.infer<typeof ItsaplanTestResponse>;

/**
 * `POST /api/integrations/itsaplan/agents`: the team's AI agents that have API keys, listed with
 * a manager's key (used for this request only, never saved). `teamId` comes from the test's
 * `account.teams`.
 */
export const ItsaplanAgentsRequest = ItsaplanTestRequest.extend({ teamId: z.int().positive() });
export type ItsaplanAgentsRequest = z.infer<typeof ItsaplanAgentsRequest>;

export const ItsaplanAgent = z.object({
  /** itsaplan's agent id. */
  agentId: z.int(),
  /** The agent's user id: what its key's `GET /me` reports. */
  userId: z.string(),
  name: z.string(),
  username: z.string(),
  teamId: z.int(),
});
export type ItsaplanAgent = z.infer<typeof ItsaplanAgent>;

export const ItsaplanAgentsResponse = z.object({ agents: z.array(ItsaplanAgent) });
export type ItsaplanAgentsResponse = z.infer<typeof ItsaplanAgentsResponse>;

/**
 * `PUT /api/integrations/itsaplan`: test the key and, when it works, save the base URL (settings)
 * and the key (keychain). With `agentUserId` (the picked agent) the key must belong to that agent.
 * CodeDen never creates or regenerates itsaplan keys.
 */
export const SaveItsaplanRequest = z.object({
  baseUrl: ItsaplanBaseUrl,
  key: ApiKey,
  agentUserId: z.string().min(1).optional(),
});
export type SaveItsaplanRequest = z.infer<typeof SaveItsaplanRequest>;

export const SaveItsaplanResponse = ItsaplanIntegrationStatus.extend({ account: ItsaplanAccount });
export type SaveItsaplanResponse = z.infer<typeof SaveItsaplanResponse>;
