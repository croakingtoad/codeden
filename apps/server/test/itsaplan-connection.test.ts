import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ItsaplanAgentsResponse,
  ItsaplanIntegrationStatus,
  ItsaplanTestResponse,
  SaveItsaplanResponse,
} from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type RunningServer, startServer } from "../src";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { removeTree } from "./support/remove-tree";

/**
 * Settings → Integrations → itsaplan (CDEN-30, FR-ID1) over HTTP, against an itsaplan double at
 * the `fetch` boundary that answers with the shapes of the CDEN-24 fixtures and itsaplan's own
 * rules: `GET /me` answers 200 `{authenticated:false}` for an unknown key, other routes 401.
 */

const FIXTURES = join(import.meta.dirname, "fixtures/itsaplan");
const fixture = (name: string) =>
  (JSON.parse(readFileSync(join(FIXTURES, name), "utf8")) as { response: { body: unknown } })
    .response.body;
const ME = fixture("me.json") as { user: Record<string, unknown> };
const AGENTS = fixture("ai-agents.json") as Array<Record<string, unknown>>;
const MONET = AGENTS.find((a) => a.username === "monet") as { userId: string; name: string };

const URL_OK = "https://plan.test/api";
const TEAM = { id: 1, workspaceId: 1, name: "Team", slug: "team", ref: "team", mcpEnabled: true };
const KEYS: Record<string, { user: Record<string, unknown>; role: string }> = {
  "manager-key": {
    user: { ...ME.user, id: "user-marty", name: "Marty", username: "marty", isAgent: false },
    role: "manager",
  },
  "member-key": {
    user: { ...ME.user, id: "user-mia", name: "Mia", username: "mia", isAgent: false },
    role: "member",
  },
  "monet-key": {
    user: { ...ME.user, id: MONET.userId, name: MONET.name, username: "monet", isAgent: true },
    role: "agent",
  },
};

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

const itsaplan: typeof fetch = async (input, init) => {
  const url = new URL(String(input));
  if (url.hostname === "down.test") throw new TypeError("fetch failed");
  if (url.hostname === "slow.test") {
    // Never answers; only the client's timeout ends the request.
    return new Promise((_, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    });
  }
  if (url.hostname === "busy.test") {
    return json(429, { error: "Too many requests" }, { "retry-after": "30" });
  }
  if (url.hostname === "elsewhere.test") return json(404, { error: "Not found" });
  const key = new Headers(init?.headers).get("x-api-key") ?? "";
  const path = url.pathname.replace(/^\/api/, "");
  // Revoked between the two requests of a test: /me still knew it, /teams no longer does.
  if (key === "revoked-key" && path !== "/me") return json(401, { error: "Unauthorized" });
  const account = KEYS[key === "revoked-key" ? "manager-key" : key];
  if (path === "/me") {
    return json(
      200,
      account ? { authenticated: true, user: account.user } : { authenticated: false },
    );
  }
  if (!account) return json(401, { error: "Unauthorized" });
  if (path === "/teams") return json(200, [{ ...TEAM, role: account.role }]);
  if (path === "/teams/1/ai-agents") {
    if (account.role !== "manager") return json(403, { error: "Forbidden" });
    const internal = { ...AGENTS[0], id: 99, userId: "user-inside", username: "inside" };
    return json(200, [...AGENTS, { ...internal, kind: "internal" }]);
  }
  return json(404, { error: "Not found" });
};

const TOKEN = "t".repeat(64);
const auth = { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" };
let home: string;
let server: RunningServer;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), "codeden-itsaplan-"));
  server = await startServer({
    port: 0,
    dataDir: home,
    token: TOKEN,
    runner: false,
    secrets: "memory",
    checkSetupOnStart: false,
    itsaplan: { fetch: itsaplan, timeoutMs: 200 },
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await server.close();
  await removeTree(home);
});

async function api(method: string, path: string, body?: unknown) {
  const res = await fetch(`${server.url}/api/integrations/itsaplan${path}`, {
    method,
    headers: auth,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  return { status: res.status, text, body: JSON.parse(text) as Record<string, unknown> };
}

const errorCode = (r: { body: Record<string, unknown> }) => (r.body.error as { code: string }).code;

/** Every trace of a key the server could leave: responses aside, the event log. */
function eventLog(): string {
  return JSON.stringify(server.services.store.listAfter(0, 100_000));
}

describe("itsaplan integration settings", () => {
  it("starts unconnected", async () => {
    const r = await api("GET", "");
    expect(ItsaplanIntegrationStatus.parse(r.body)).toEqual({
      baseUrl: null,
      keySet: false,
      keychain: "memory",
    });
  });

  it("tests a key with GET /me and says who it belongs to, without saving it", async () => {
    const r = await api("POST", "/test", { baseUrl: URL_OK, key: "manager-key" });
    expect(r.status).toBe(200);
    expect(ItsaplanTestResponse.parse(r.body).account).toEqual({
      userId: "user-marty",
      name: "Marty",
      username: "marty",
      kind: "user",
      teams: [{ id: 1, name: "Team", ref: "team", role: "manager" }],
    });
    expect(r.text).not.toContain("manager-key");
    expect(await server.services.secrets.get("itsaplan.token")).toBeNull();
  });

  it("reports an agent's key as kind agent", async () => {
    const r = await api("POST", "/test", { baseUrl: URL_OK, key: "monet-key" });
    expect(ItsaplanTestResponse.parse(r.body).account).toMatchObject({
      userId: MONET.userId,
      username: "monet",
      kind: "agent",
    });
  });

  it("lists the team's AI agents that have keys with a manager's key", async () => {
    const r = await api("POST", "/agents", { baseUrl: URL_OK, key: "manager-key", teamId: 1 });
    expect(r.status).toBe(200);
    const { agents } = ItsaplanAgentsResponse.parse(r.body);
    expect(agents.map((a) => a.username)).toEqual(["monet", "freddy"]);
    expect(agents[0]).toEqual({
      agentId: 12,
      userId: MONET.userId,
      name: MONET.name,
      username: "monet",
      teamId: 1,
    });
    expect(await server.services.secrets.get("itsaplan.token")).toBeNull();
  });

  it("saves the picked agent's key to the keychain and the base URL to settings", async () => {
    const invalidate = vi.spyOn(ItsaplanTracker.prototype, "invalidateKey");
    const r = await api("PUT", "", {
      baseUrl: URL_OK,
      key: "monet-key",
      agentUserId: MONET.userId,
    });
    expect(r.status).toBe(200);
    const saved = SaveItsaplanResponse.parse(r.body);
    expect(saved).toMatchObject({ baseUrl: URL_OK, keySet: true, account: { username: "monet" } });
    expect(r.text).not.toContain("monet-key");
    expect(await server.services.secrets.get("itsaplan.token")).toBe("monet-key");
    expect(server.services.settings.get().integrations.itsaplan.baseUrl).toBe(URL_OK);
    expect(eventLog()).toContain(URL_OK);
    expect(eventLog()).not.toContain("monet-key");
    // Trackers drop the key they cached, so what CodeDen writes moves to the new agent.
    expect(invalidate).toHaveBeenCalled();

    // `{}` re-tests the saved connection.
    const again = await api("POST", "/test", {});
    expect(ItsaplanTestResponse.parse(again.body).account.username).toBe("monet");
    expect((await api("GET", "")).body).toMatchObject({ baseUrl: URL_OK, keySet: true });
  });

  it("refuses a key that belongs to someone other than the picked agent", async () => {
    const r = await api("PUT", "", {
      baseUrl: URL_OK,
      key: "manager-key",
      agentUserId: MONET.userId,
    });
    expect(r.status).toBe(422);
    expect(errorCode(r)).toBe("itsaplan_wrong_agent");
    expect((r.body.error as { message: string }).message).toContain("@marty");
    expect(await server.services.secrets.get("itsaplan.token")).toBeNull();
    expect(server.services.settings.get().integrations.itsaplan.baseUrl).toBeNull();
  });

  it("disconnects by removing the key", async () => {
    await api("PUT", "", { baseUrl: URL_OK, key: "monet-key" });
    const r = await api("DELETE", "");
    expect(r.body).toMatchObject({ baseUrl: URL_OK, keySet: false });
    expect(await server.services.secrets.get("itsaplan.token")).toBeNull();
    const test = await api("POST", "/test", {});
    expect([test.status, errorCode(test)]).toEqual([409, "itsaplan_not_connected"]);
  });
});

describe("itsaplan integration errors", () => {
  it("a wrong key is itsaplan_unauthorized (422, not CodeDen's own 401), and is not saved", async () => {
    for (const r of [
      await api("POST", "/test", { baseUrl: URL_OK, key: "nope" }),
      await api("PUT", "", { baseUrl: URL_OK, key: "nope" }),
    ]) {
      expect([r.status, errorCode(r)]).toEqual([422, "itsaplan_unauthorized"]);
      expect(r.text).not.toContain('nope"');
    }
    expect(await server.services.secrets.get("itsaplan.token")).toBeNull();
  });

  it("a key revoked after /me (401 on the next call) is itsaplan_unauthorized", async () => {
    const r = await api("POST", "/test", { baseUrl: URL_OK, key: "revoked-key" });
    expect([r.status, errorCode(r)]).toEqual([422, "itsaplan_unauthorized"]);
  });

  it("a key that may not list agents is itsaplan_forbidden (403)", async () => {
    const r = await api("POST", "/agents", { baseUrl: URL_OK, key: "member-key", teamId: 1 });
    expect([r.status, errorCode(r)]).toEqual([403, "itsaplan_forbidden"]);
    expect((r.body.error as { message: string }).message).toContain("manager");
  });

  it("an unreachable or silent itsaplan is itsaplan_unreachable (502)", async () => {
    const down = await api("POST", "/test", {
      baseUrl: "https://down.test/api",
      key: "manager-key",
    });
    expect([down.status, errorCode(down)]).toEqual([502, "itsaplan_unreachable"]);
    const slow = await api("POST", "/test", {
      baseUrl: "https://slow.test/api",
      key: "manager-key",
    });
    expect([slow.status, errorCode(slow)]).toEqual([502, "itsaplan_unreachable"]);
    expect((slow.body.error as { message: string }).message).toContain("did not answer");
  });

  it("a URL where no itsaplan API answers is itsaplan_not_found (404)", async () => {
    const r = await api("POST", "/test", { baseUrl: "https://elsewhere.test", key: "manager-key" });
    expect([r.status, errorCode(r)]).toEqual([404, "itsaplan_not_found"]);
  });

  it("a rate limit is itsaplan_rate_limited (503), the client's backoff", async () => {
    const r = await api("POST", "/test", { baseUrl: "https://busy.test/api", key: "manager-key" });
    expect([r.status, errorCode(r)]).toEqual([503, "itsaplan_rate_limited"]);
  });

  it("only http and https base URLs are accepted, checked when saved", async () => {
    for (const baseUrl of ["ftp://plan.test/api", "file:///etc/passwd", "not a url"]) {
      const put = await api("PUT", "", { baseUrl, key: "manager-key" });
      expect([put.status, errorCode(put)]).toEqual([400, "itsaplan_invalid_url"]);
      const test = await api("POST", "/test", { baseUrl, key: "manager-key" });
      expect([test.status, errorCode(test)]).toEqual([400, "itsaplan_invalid_url"]);
    }
    expect(await server.services.secrets.get("itsaplan.token")).toBeNull();
    const patch = await fetch(`${server.url}/api/settings`, {
      method: "PATCH",
      headers: auth,
      body: JSON.stringify({ integrations: { itsaplan: { baseUrl: "ftp://plan.test" } } }),
    });
    expect(patch.status).toBe(400);
    expect(server.services.settings.get().integrations.itsaplan.baseUrl).toBeNull();
  });

  it("never sends the saved key to a URL other than the saved one", async () => {
    await api("PUT", "", { baseUrl: URL_OK, key: "monet-key" });
    for (const body of [
      { baseUrl: "https://evil.test/api" },
      { baseUrl: "https://evil.test/api", teamId: 1 },
    ]) {
      const r = await api("POST", "teamId" in body ? "/agents" : "/test", body);
      expect([r.status, errorCode(r)]).toEqual([400, "itsaplan_key_required"]);
    }
    // The saved URL, given explicitly, still uses the saved key.
    const same = await api("POST", "/test", { baseUrl: URL_OK });
    expect(same.status).toBe(200);
  });

  it("testing without a saved URL asks for one", async () => {
    const r = await api("POST", "/test", { key: "manager-key" });
    expect([r.status, errorCode(r)]).toEqual([400, "itsaplan_invalid_url"]);
  });
});

describe("a key save that fails in the keychain (CDEN-111)", () => {
  /** Whether a tracker that was told the key is changing still holds its requests. */
  function holdClosed(): () => boolean {
    const changing = vi.spyOn(ItsaplanTracker.prototype, "keyChanging");
    return () =>
      changing.mock.contexts.some((t) => (t as unknown as { changing: boolean }).changing);
  }
  const save = () => server.services.itsaplan.save({ baseUrl: URL_OK, key: "manager-key" });

  it("rejects with the URL step's error when putting the previous key back fails too", async () => {
    const held = holdClosed();
    vi.spyOn(server.services.store, "append").mockImplementation(() => {
      throw new Error("disk full");
    });
    vi.spyOn(server.services.secrets, "delete").mockRejectedValue(new Error("keychain locked"));
    const error = await save().then(
      () => null,
      (e: Error) => e,
    );
    expect(error?.message).toMatch(/^disk full .*keychain locked/);
    expect((error?.cause as Error | undefined)?.message).toBe("keychain locked");
    // The pair may not match: trackers stay held until the next save or disconnect.
    expect(held()).toBe(true);
  });

  it("keeps both failures when a step throws a non-Error and putting the key back fails too (CDEN-322)", async () => {
    const held = holdClosed();
    vi.spyOn(server.services.store, "append").mockImplementation(() => {
      throw "disk full";
    });
    vi.spyOn(server.services.secrets, "delete").mockRejectedValue(new Error("keychain locked"));
    const error = await save().then(
      () => null,
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toMatch(/disk full.*keychain locked/);
    expect((error as Error).cause).toBe("disk full");
    expect(held()).toBe(true);
  });

  it("rejects with the keychain read's error and holds nothing when the key can't be read", async () => {
    const held = holdClosed();
    vi.spyOn(server.services.secrets, "get").mockRejectedValue(new Error("keychain locked"));
    await expect(save()).rejects.toThrow("keychain locked");
    expect(held()).toBe(false);
  });
});
