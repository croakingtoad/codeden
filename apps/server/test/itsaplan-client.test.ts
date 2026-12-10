import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ServiceError } from "../src/services/errors";
import { MemorySecretStore } from "../src/services/secrets";
import {
  ItsaplanClient,
  ItsaplanNotConnectedError,
  ItsaplanRateLimitError,
} from "../src/services/trackers/itsaplan/client";

const fixture = (name: string) =>
  JSON.parse(readFileSync(new URL(`./fixtures/itsaplan/${name}`, import.meta.url), "utf8"));

const NOW = new Date("2026-12-02T10:00:00Z").getTime();

type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

/** A fake itsaplan that answers from `replies` in order and records each request. */
function setup(replies: Reply[]) {
  const secrets = new MemorySecretStore();
  const calls: Array<{ url: string; method: string; headers: Headers; body: string | null }> = [];
  const fetchFn = (async (input: string | URL | Request, init?: RequestInit) => {
    calls.push({
      url: String(input),
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: (init?.body as string | undefined) ?? null,
    });
    const reply = replies.shift();
    if (!reply) throw new Error("unexpected request");
    return new Response(reply.body === undefined ? null : JSON.stringify(reply.body), {
      status: reply.status,
      headers: { "content-type": "application/json", ...reply.headers },
    });
  }) as typeof fetch;
  const client = new ItsaplanClient({
    secrets,
    baseUrl: "http://itsaplan.test/api/",
    fetch: fetchFn,
  });
  return { secrets, calls, client };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(NOW);
});
afterEach(() => vi.useRealTimers());

describe("ItsaplanClient", () => {
  it("sends the keychain key as x-api-key, never as a bearer token", async () => {
    const me = fixture("me.json").response.body;
    const { secrets, calls, client } = setup([{ status: 200, body: me }]);
    await secrets.set("itsaplan.token", " key-1 \n");

    expect(
      await client.get("/projects/CDEN/issues", { limit: 50, updatedFrom: undefined }),
    ).toEqual(me);
    expect(calls[0]?.url).toBe("http://itsaplan.test/api/projects/CDEN/issues?limit=50");
    expect(calls[0]?.headers.get("x-api-key")).toBe("key-1");
    expect(calls[0]?.headers.get("authorization")).toBeNull();
  });

  it("sends JSON bodies and resolves an empty 204 to undefined", async () => {
    const { secrets, calls, client } = setup([{ status: 204 }]);
    await secrets.set("itsaplan.token", "key-1");

    expect(await client.post("/agent-runs/r1/result", { status: "succeeded" })).toBeUndefined();
    expect(calls[0]?.method).toBe("POST");
    expect(calls[0]?.headers.get("content-type")).toBe("application/json");
    expect(calls[0]?.body).toBe('{"status":"succeeded"}');
  });

  it("says itsaplan is not connected when the keychain has no key", async () => {
    const { calls, client } = setup([]);
    await expect(client.get("/me")).rejects.toBeInstanceOf(ItsaplanNotConnectedError);
    expect(calls).toHaveLength(0);
  });

  it("on 401 reads the keychain again once and retries with a replaced key", async () => {
    const { secrets, calls, client } = setup([
      { status: 200, body: {} },
      { status: 401, body: { error: "Unauthorized" } },
      { status: 200, body: { ok: true } },
    ]);
    await secrets.set("itsaplan.token", "old");
    await client.get("/me"); // caches "old"
    await secrets.set("itsaplan.token", "new");

    expect(await client.get("/me")).toEqual({ ok: true });
    expect(calls.map((c) => c.headers.get("x-api-key"))).toEqual(["old", "old", "new"]);
  });

  it("doesn't cache a keychain read that an invalidate overtook (CDEN-323)", async () => {
    const { secrets, calls, client } = setup([
      { status: 200, body: {} },
      { status: 200, body: {} },
    ]);
    let release!: (key: string) => void;
    vi.spyOn(secrets, "get").mockImplementationOnce(
      () => new Promise<string>((resolve) => (release = resolve)),
    );
    const pending = client.get("/me"); // its keychain read is held open
    client.invalidate();
    await secrets.set("itsaplan.token", "new");
    release("old"); // the held read resolves with the key from before the save
    await pending;

    await client.get("/me");
    expect(calls.map((c) => c.headers.get("x-api-key"))).toEqual(["old", "new"]);
  });

  it("on 401 with the same key raises a reconnect notice", async () => {
    const { secrets, calls, client } = setup([{ status: 401, body: { error: "Unauthorized" } }]);
    await secrets.set("itsaplan.token", "revoked");

    const error = await client.get("/me").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ItsaplanNotConnectedError);
    expect(error).toMatchObject({ status: 409, code: "itsaplan_not_connected" });
    expect((error as Error).message).toMatch(/rejected the API key.*Reconnect itsaplan/);
    expect(calls).toHaveLength(1);
  });

  it("on 401 after the retry too raises the reconnect notice", async () => {
    const { secrets, client } = setup([
      { status: 200, body: {} },
      { status: 401 },
      { status: 401 },
    ]);
    await secrets.set("itsaplan.token", "a");
    await client.get("/me");
    await secrets.set("itsaplan.token", "b");
    await expect(client.get("/me")).rejects.toBeInstanceOf(ItsaplanNotConnectedError);
  });

  it("turns a 429 into a rate-limit error that backs off for retry-after seconds", async () => {
    const limited = fixture("rate-limit-429.json").response;
    const { secrets, client } = setup([limited]);
    await secrets.set("itsaplan.token", "key-1");

    const error = await client.get("/projects/CDEN/issues").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ItsaplanRateLimitError);
    expect((error as ItsaplanRateLimitError).resetAt).toBe(NOW + 42_000);
    expect(error).toMatchObject({ status: 503, code: "itsaplan_rate_limited" });
  });

  it("backs off a minute after a 429 without retry-after, as GitHub does", async () => {
    const { secrets, client } = setup([{ status: 429, body: { code: "RATE_LIMITED" } }]);
    await secrets.set("itsaplan.token", "key-1");

    const error = await client.get("/me").catch((e: unknown) => e);
    expect((error as ItsaplanRateLimitError).resetAt).toBe(NOW + 60_000);
  });

  it("maps other failures to ServiceErrors with itsaplan's message", async () => {
    const { secrets, client } = setup([
      { status: 409, body: { error: "A label with this name already exists" } },
      { status: 404, body: { error: "Issue not found" } },
      { status: 500 },
    ]);
    await secrets.set("itsaplan.token", "key-1");

    await expect(client.post("/projects/CDEN/labels", { name: "x" })).rejects.toMatchObject({
      status: 409,
      code: "itsaplan_conflict",
      message: "itsaplan: A label with this name already exists",
    });
    await expect(client.get("/issues/1")).rejects.toMatchObject({ code: "itsaplan_not_found" });
    await expect(client.get("/issues/2")).rejects.toMatchObject({ status: 502 });
  });

  it("turns a 2xx body that is not JSON into an itsaplan ServiceError", async () => {
    const secrets = new MemorySecretStore();
    await secrets.set("itsaplan.token", "key-1");
    const client = new ItsaplanClient({
      secrets,
      baseUrl: "http://itsaplan.test/api",
      fetch: (async () =>
        new Response("<html>Bad gateway</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        })) as typeof fetch,
    });

    const error = await client.get("/me").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(ServiceError);
    expect(error).toMatchObject({
      status: 502,
      code: "itsaplan_error",
      message: "itsaplan returned a response that is not JSON",
    });
  });

  it("rejects a malformed or non-http(s) base URL with an itsaplan ServiceError", () => {
    for (const baseUrl of ["not a url", "ftp://plan.test/api", "file:///etc"]) {
      let error: unknown;
      try {
        new ItsaplanClient({ secrets: new MemorySecretStore(), baseUrl });
      } catch (e) {
        error = e;
      }
      expect(error).toBeInstanceOf(ServiceError);
      expect(error).toMatchObject({
        status: 400,
        code: "itsaplan_invalid_url",
        message: "itsaplan base URL is not valid: enter an http:// or https:// URL",
      });
    }
  });
});
