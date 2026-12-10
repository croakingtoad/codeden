import type {
  ItsaplanAccount,
  ItsaplanAgent,
  ItsaplanAgentsRequest,
  ItsaplanIdentity,
  ItsaplanIntegrationStatus,
  ItsaplanProjectSummary,
  ItsaplanTeam,
  ItsaplanTestRequest,
  NewEvent,
  Project,
  SaveItsaplanRequest,
  SaveItsaplanResponse,
} from "@codeden/contracts";
import { z } from "zod";
import type { EventStore } from "../../../events/store";
import type { SettingsStore } from "../../../settings-store";
import { errorMessage, ServiceError } from "../../errors";
import { MemorySecretStore, type SecretStore } from "../../secrets";
import { ItsaplanClient, ItsaplanNotConnectedError } from "./client";
import { sameUrl } from "./tracker";

/** How long a connection test waits for itsaplan before calling it unreachable. */
const TEST_TIMEOUT_MS = 10_000;

export interface ItsaplanConnectionDeps {
  /** The keychain; the key is `itsaplan.token`. */
  secrets: SecretStore;
  settings: Pick<SettingsStore, "get" | "update">;
  store: Pick<EventStore, "append">;
  /**
   * Every project, archived ones included. When the saved URL changes, the itsaplan projects
   * move to it in the same append (their tracker URL is never set per project), which resets
   * their synced issues (FR-S11): the old URL's rows may be another server's. When the saved key
   * belongs to another account, their identity moves to it in that append too (CDEN-119).
   */
  projects?: () => Project[];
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
const ProjectsBody = z.array(
  z.object({
    key: z.string(),
    ref: z.string(),
    name: z.string(),
    teamName: z.string(),
    archivedAt: z.string().nullable().optional(),
  }),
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

  /** The projects the saved key can see (not archived), for the project key picker. */
  async projects(): Promise<ItsaplanProjectSummary[]> {
    const client = await this.clientFor({});
    return parse(ProjectsBody, await call(() => client.get("/projects")), "/projects")
      .filter((p) => !p.archivedAt)
      .map(({ key, ref, name, teamName }) => ({ key, ref, name, teamName }));
  }

  /** Test the key; when it works (and belongs to the picked agent), save it and the URL. */
  save(req: SaveItsaplanRequest): Promise<SaveItsaplanResponse> {
    // In the queue from the start, so saves and disconnects apply in the order they arrived.
    return this.exclusive(async () => {
      const account = await this.test(req);
      if (req.agentUserId !== undefined && account.userId !== req.agentUserId) {
        throw new ServiceError(
          422,
          "itsaplan_wrong_agent",
          `This key belongs to ${account.username ? `@${account.username}` : account.name}, not to the agent you picked`,
        );
      }
      await this.replace(req.key, req.baseUrl, identityOf(account));
      this.deps.onKeyChanged?.();
      return { ...(await this.status()), account };
    });
  }

  /** Remove the key from the keychain (the base URL stays). */
  disconnect(): Promise<ItsaplanIntegrationStatus> {
    return this.exclusive(async () => {
      try {
        await this.deps.secrets.delete("itsaplan.token");
      } finally {
        this.deps.onKeyChanged?.();
      }
      return this.status();
    });
  }

  /**
   * Run `work` between key saves, never during one: a project tracker save reads the saved key's
   * account and URL, then appends, so a key save in between would be undone (CDEN-119).
   */
  serialized<T>(work: () => Promise<T>): Promise<T> {
    return this.exclusive(work);
  }

  /**
   * Saves and disconnects run one at a time, so the hold of one never ends inside another and the
   * keychain never pairs one save's key with another's URL (CDEN-109).
   */
  private writing: Promise<unknown> = Promise.resolve();
  private exclusive<T>(write: () => Promise<T>): Promise<T> {
    const run = this.writing.then(write, write);
    this.writing = run.catch(() => {});
    return run;
  }

  /**
   * Write the key, then the URL and the projects' URL and identity in one append. If a step fails,
   * the previous key (and URL) go back before the hold ends, so the new key never goes to the old
   * URL and no project names the new account with the old key, or the reverse. If putting them
   * back fails too, the hold stays: trackers send nothing until the next save or disconnect, and
   * the save still fails with the first error, the restore failure added to it.
   */
  private async replace(
    key: string,
    baseUrl: string,
    identity: Omit<ItsaplanIdentity, "actsAs">,
  ): Promise<void> {
    // Read before the hold: if the keychain can't be read, nothing changed and nothing is held.
    const previousKey = await this.deps.secrets.get("itsaplan.token");
    const previousUrl = this.deps.settings.get().integrations.itsaplan.baseUrl;
    // Project trackers hold their requests until the key and the URL are both the new ones, so
    // neither key ever reaches the other URL (CDEN-108).
    this.deps.onKeyChanging?.();
    try {
      await this.deps.secrets.set("itsaplan.token", key);
      const events: NewEvent[] = [];
      if (previousUrl !== baseUrl) {
        const settings = this.deps.settings.update({ integrations: { itsaplan: { baseUrl } } });
        events.push({ type: "settings.updated", sessionId: null, payload: { settings } });
      }
      events.push(...this.follow(baseUrl, identity));
      if (events.length > 0) this.deps.store.append(events);
    } catch (error) {
      try {
        if (previousKey === null) await this.deps.secrets.delete("itsaplan.token");
        else await this.deps.secrets.set("itsaplan.token", previousKey);
        // No event was appended (that is the last step), so the log already names the old URL.
        if (this.deps.settings.get().integrations.itsaplan.baseUrl !== previousUrl) {
          this.deps.settings.update({ integrations: { itsaplan: { baseUrl: previousUrl } } });
        }
      } catch (restoreError) {
        // Keep the first error's class, status and code (routes answer with them); say in its
        // message that a save is needed, and keep the restore failure as its cause.
        if (error instanceof Error) {
          error.message += ` (putting the previous key back failed too: ${errorMessage(restoreError)}; save the key again)`;
          error.cause ??= restoreError;
          throw error;
        }
        // A non-Error can't carry the restore failure, so wrap it (CDEN-322).
        throw new Error(
          `Saving the itsaplan key failed: ${errorMessage(error)} (putting the previous key back failed too: ${errorMessage(restoreError)}; save the key again)`,
          { cause: error },
        );
      }
      this.deps.onKeyChanged?.();
      throw error;
    }
  }

  /**
   * `project.updated` for each itsaplan project not on `baseUrl` or not under the saved key's
   * account, moving it there. Every write goes out with the saved key, so the account CodeDen
   * recognises as itself (FR-ID3) is always the key's; each project keeps its `actsAs`.
   */
  private follow(baseUrl: string, identity: Omit<ItsaplanIdentity, "actsAs">): NewEvent[] {
    const updatedAt = new Date().toISOString();
    return (this.deps.projects?.() ?? []).flatMap((project): NewEvent[] => {
      const tracker = project.tracker;
      if (tracker?.kind !== "itsaplan") return [];
      const sameAccount =
        tracker.identity.itsaplanUserId === identity.itsaplanUserId &&
        tracker.identity.username === identity.username;
      if (sameUrl(tracker.baseUrl, baseUrl) && sameAccount) return [];
      const moved = {
        ...project,
        tracker: {
          ...tracker,
          ...(!sameUrl(tracker.baseUrl, baseUrl) && { baseUrl }),
          identity: { ...identity, actsAs: tracker.identity.actsAs },
        },
        updatedAt,
      };
      return [{ type: "project.updated", sessionId: null, payload: { project: moved } }];
    });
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

/** The tracker identity of an account: who CodeDen writes as, and recognises as itself. */
export function identityOf(account: ItsaplanAccount): Omit<ItsaplanIdentity, "actsAs"> {
  return { itsaplanUserId: account.userId, username: account.username ?? account.name };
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

/**
 * An itsaplan answer that doesn't match its schema: still a `502 itsaplan_error` on the wire, but
 * callers can tell it from an outage (CDEN-125).
 */
export class ItsaplanUnreadableError extends ServiceError {
  constructor(what: string) {
    super(502, "itsaplan_error", `itsaplan's ${what} answer was not understood`);
    this.name = "ItsaplanUnreadableError";
  }
}

function parse<T>(schema: z.ZodType<T>, body: unknown, what: string): T {
  const result = schema.safeParse(body);
  if (!result.success) throw new ItsaplanUnreadableError(what);
  return result.data;
}
