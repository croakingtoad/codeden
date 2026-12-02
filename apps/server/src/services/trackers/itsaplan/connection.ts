import type {
  ItsaplanAccount,
  ItsaplanAgent,
  ItsaplanAgentsRequest,
  ItsaplanIntegrationStatus,
  ItsaplanTeam,
  ItsaplanTestRequest,
  SaveItsaplanRequest,
  SaveItsaplanResponse,
} from "@codeden/contracts";
import { z } from "zod";
import type { EventStore } from "../../../events/store";
import type { SettingsStore } from "../../../settings-store";
import { ServiceError } from "../../errors";
import { MemorySecretStore, type SecretStore } from "../../secrets";
import { ItsaplanClient, ItsaplanNotConnectedError } from "./client";

/** How long a connection test waits for itsaplan before calling it unreachable. */
const TEST_TIMEOUT_MS = 10_000;

export interface ItsaplanConnectionDeps {
  /** The keychain; the key is `itsaplan.token`. */
  secrets: SecretStore;
  settings: Pick<SettingsStore, "get" | "update">;
  store: Pick<EventStore, "append">;
  /** The saved key and URL are about to change: project trackers hold their requests. */
  onKeyChanging?: () => void;
  /** The saved key changed: clients that cached the old one read it again. */
  onKeyChanged?: () => void;
  /** Tests pass a fake itsaplan. */
  fetch?: typeof fetch;
  timeoutMs?: number;
}

// The parts of itsaplan's responses read here (shapes: test/fixtures/itsaplan).
const MeBody = z.union([
  z.object({ authenticated: z.literal(false) }),
  z.object({
    authenticated: z.literal(true),
    user: z.object({
      id: z.string(),
      name: z.string(),
      username: z.string().nullable(),
      isAgent: z.boolean(),
    }),
  }),
]);
const TeamsBody = z.array(
  z.object({ id: z.int(), name: z.string(), ref: z.string(), role: z.string() }),
);
const AgentsBody = z.array(
  z.object({
    id: z.int(),
    teamId: z.int(),
    userId: z.string(),
    name: z.string(),
    username: z.string(),
    /** `external` agents get API keys; `internal` ones run inside itsaplan and have none. */
    kind: z.string(),
  }),
);

/**
 * Settings → Integrations → itsaplan (FR-ID1): test a key with `GET /me`, list a team's AI agents
 * with a manager's key, and save the picked agent's key. Keys go to the keychain only: they are
 * never returned, logged or put in an event, and a key under test is never saved. CodeDen never
 * creates or regenerates itsaplan keys.
 */
export class ItsaplanConnection {
  constructor(private readonly deps: ItsaplanConnectionDeps) {}

  async status(): Promise<ItsaplanIntegrationStatus> {
    return {
      baseUrl: this.deps.settings.get().integrations.itsaplan.baseUrl,
      keySet: (await this.deps.secrets.get("itsaplan.token")) !== null,
      keychain: this.deps.secrets.backend,
    };
  }

  /** Who the key (default: the saved one) belongs to. */
  async test(req: ItsaplanTestRequest): Promise<ItsaplanAccount> {
    const client = await this.clientFor(req);
    const me = parse(
      MeBody,
      await call(() => client.get("/me"), {
        notFound:
          "No itsaplan API answered at this URL: check the base URL (it usually ends in /api)",
      }),
      "/me",
    );
    if (!me.authenticated) throw unauthorized();
    const teams: ItsaplanTeam[] = parse(
      TeamsBody,
      await call(() => client.get("/teams")),
      "/teams",
    );
    return {
      userId: me.user.id,
      name: me.user.name,
      username: me.user.username,
      kind: me.user.isAgent ? "agent" : "user",
      teams: teams.map(({ id, name, ref, role }) => ({ id, name, ref, role })),
    };
  }

  /** The team's AI agents that can have an API key. */
  async agents(req: ItsaplanAgentsRequest): Promise<ItsaplanAgent[]> {
    const client = await this.clientFor(req);
    const body = await call(() => client.get(`/teams/${req.teamId}/ai-agents`), {
      forbidden: "This key may not list the team's AI agents: use a team owner's or manager's key",
    });
    return parse(AgentsBody, body, "ai-agents")
      .filter((a) => a.kind === "external")
      .map((a) => ({
        agentId: a.id,
        userId: a.userId,
        name: a.name,
        username: a.username,
        teamId: a.teamId,
      }));
  }

  /** Test the key; when it works (and belongs to the picked agent), save it and the URL. */
  async save(req: SaveItsaplanRequest): Promise<SaveItsaplanResponse> {
    const account = await this.test(req);
    if (req.agentUserId !== undefined && account.userId !== req.agentUserId) {
      throw new ServiceError(
        422,
        "itsaplan_wrong_agent",
        `This key belongs to ${account.username ? `@${account.username}` : account.name}, not to the agent you picked`,
      );
    }
    // Project trackers hold their requests until the key and the URL are both the new ones, so
    // neither key ever reaches the other URL (CDEN-108).
    this.deps.onKeyChanging?.();
    try {
      await this.deps.secrets.set("itsaplan.token", req.key);
      if (this.deps.settings.get().integrations.itsaplan.baseUrl !== req.baseUrl) {
        const settings = this.deps.settings.update({
          integrations: { itsaplan: { baseUrl: req.baseUrl } },
        });
        this.deps.store.append([
          { type: "settings.updated", sessionId: null, payload: { settings } },
        ]);
      }
    } finally {
      this.deps.onKeyChanged?.();
    }
    return { ...(await this.status()), account };
  }

  /** Remove the key from the keychain (the base URL stays). */
  async disconnect(): Promise<ItsaplanIntegrationStatus> {
    await this.deps.secrets.delete("itsaplan.token");
    this.deps.onKeyChanged?.();
    return this.status();
  }

  /** A client for the given key and URL, falling back to the saved ones. */
  private async clientFor(req: ItsaplanTestRequest): Promise<ItsaplanClient> {
    const saved = this.deps.settings.get().integrations.itsaplan.baseUrl;
    const baseUrl = req.baseUrl ?? saved;
    if (!baseUrl) {
      throw new ServiceError(400, "itsaplan_invalid_url", "Enter the itsaplan base URL");
    }
    // The saved key only ever goes to the saved URL, never to a host the request names.
    if (req.key === undefined && baseUrl !== saved) {
      throw new ServiceError(400, "itsaplan_key_required", "Enter the API key to use this URL");
    }
    const key = req.key ?? (await this.deps.secrets.get("itsaplan.token"));
    if (!key) throw new ItsaplanNotConnectedError("No itsaplan API key is saved: enter one");
    // The key under test lives in this client's own store, not in the keychain.
    const secrets = new MemorySecretStore();
    await secrets.set("itsaplan.token", key);
    return new ItsaplanClient({
      secrets,
      baseUrl,
      fetch: this.deps.fetch,
      timeoutMs: this.deps.timeoutMs ?? TEST_TIMEOUT_MS,
    });
  }
}

function unauthorized(): ServiceError {
  // Not HTTP 401: the UI reads a 401 as "CodeDen's own sign-in expired".
  return new ServiceError(
    422,
    "itsaplan_unauthorized",
    "itsaplan rejected the API key: it is wrong or was revoked",
  );
}

/** Run a request, turning a rejected key and a refusal into the settings screen's errors. */
async function call<T>(
  request: () => Promise<T>,
  messages: { forbidden?: string; notFound?: string } = {},
) {
  try {
    return await request();
  } catch (error) {
    // With its own one-key store, the client reports a 401 as "not connected".
    if (error instanceof ItsaplanNotConnectedError) throw unauthorized();
    if (
      error instanceof ServiceError &&
      error.code === "itsaplan_forbidden" &&
      messages.forbidden
    ) {
      throw new ServiceError(403, "itsaplan_forbidden", messages.forbidden);
    }
    if (error instanceof ServiceError && error.code === "itsaplan_not_found" && messages.notFound) {
      throw new ServiceError(404, "itsaplan_not_found", messages.notFound);
    }
    throw error;
  }
}

function parse<T>(schema: z.ZodType<T>, body: unknown, what: string): T {
  const result = schema.safeParse(body);
  if (!result.success) {
    throw new ServiceError(502, "itsaplan_error", `itsaplan's ${what} answer was not understood`);
  }
  return result.data;
}
