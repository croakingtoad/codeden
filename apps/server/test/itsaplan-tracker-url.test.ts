import { defaultSettings, Project, type Settings } from "@codeden/contracts";
import { describe, expect, it } from "vitest";
import { MemorySecretStore, type SecretStore } from "../src/services/secrets";
import { ItsaplanConnection } from "../src/services/trackers/itsaplan/connection";
import { ItsaplanTracker, sameUrl } from "../src/services/trackers/itsaplan/tracker";
import {
  FAKE_ITSAPLAN_URL,
  FakeItsaplan,
  itsaplanProject,
  itsaplanTracker,
} from "./fakes/itsaplan";
import { createGithubEnv } from "./support/github-env";

/**
 * CDEN-108 (NFR-4): project trackers send the saved itsaplan key only to the base URL saved in
 * Settings → Integrations, the CDEN-30 rule. Every request that leaves is logged with its origin
 * and key, so a test can show a key never reached a URL.
 */

const OTHER_URL = "https://other.test";
const NEW_KEY = "new-key";

interface Sent {
  origin: string;
  key: string | null;
  path: string;
}

/** Routes requests to a fake per origin and logs each one. */
function network(fakes: Record<string, FakeItsaplan>) {
  const sent: Sent[] = [];
  const fetch: typeof globalThis.fetch = async (input, init) => {
    const url = new URL(String(input));
    const key = new Headers(init?.headers).get("x-api-key");
    sent.push({ origin: url.origin, key, path: url.pathname });
    const fake = fakes[url.origin];
    if (!fake) return new Response("{}", { status: 404 });
    // The connection test of Settings → Integrations (GET /me, GET /teams).
    if (url.pathname === "/teams") {
      return Response.json([{ id: 1, name: "Team", ref: "team", role: "agent" }]);
    }
    return fake.fetch(input, init);
  };
  return { sent, fetch };
}

function projectAt(fake: FakeItsaplan, baseUrl: string): Project {
  const tracker = itsaplanTracker(fake);
  if (tracker.kind !== "itsaplan") throw new Error("not itsaplan");
  return { ...itsaplanProject(fake), tracker: { ...tracker, baseUrl } };
}

const CURSOR = null;

describe("ItsaplanTracker sends the key only to the saved URL (CDEN-108)", () => {
  it("a project whose URL differs fails closed with a clear error and no request", async () => {
    const fake = new FakeItsaplan();
    const secrets = new MemorySecretStore();
    await secrets.set("itsaplan.token", fake.key);
    const net = network({ [FAKE_ITSAPLAN_URL]: fake, [OTHER_URL]: fake });
    const tracker = new ItsaplanTracker({
      secrets,
      savedBaseUrl: () => FAKE_ITSAPLAN_URL,
      fetch: net.fetch,
    });
    const project = projectAt(fake, OTHER_URL);

    await expect(tracker.sync(project, CURSOR)).rejects.toMatchObject({
      code: "itsaplan_url_mismatch",
      message: expect.stringContaining("Settings → Integrations"),
    });
    await expect(tracker.getIssue(project, { number: 1, key: "CDEN-1" })).rejects.toMatchObject({
      code: "itsaplan_url_mismatch",
    });
    await expect(
      tracker.comment(project, { number: 1, key: "CDEN-1" }, "hi"),
    ).rejects.toMatchObject({ code: "itsaplan_url_mismatch" });
    expect(net.sent).toEqual([]);
  });

  it("a project at the saved URL syncs (a trailing slash is the same URL)", async () => {
    const fake = new FakeItsaplan();
    fake.addIssue({ title: "Hello", author: "ann" });
    const secrets = new MemorySecretStore();
    await secrets.set("itsaplan.token", fake.key);
    const net = network({ [FAKE_ITSAPLAN_URL]: fake });
    const tracker = new ItsaplanTracker({
      secrets,
      savedBaseUrl: () => `${FAKE_ITSAPLAN_URL}/`,
      fetch: net.fetch,
    });

    const result = await tracker.sync(projectAt(fake, FAKE_ITSAPLAN_URL), CURSOR);
    expect(result.issues.map((i) => i.title)).toEqual(["Hello"]);
    expect(net.sent.length).toBeGreaterThan(0);
    expect(net.sent.every((s) => s.origin === FAKE_ITSAPLAN_URL)).toBe(true);
  });

  it("with no saved URL nothing is sent: itsaplan is not connected", async () => {
    const fake = new FakeItsaplan();
    const secrets = new MemorySecretStore();
    await secrets.set("itsaplan.token", fake.key);
    const net = network({ [FAKE_ITSAPLAN_URL]: fake });
    const tracker = new ItsaplanTracker({ secrets, savedBaseUrl: () => null, fetch: net.fetch });

    await expect(tracker.sync(projectAt(fake, FAKE_ITSAPLAN_URL), CURSOR)).rejects.toMatchObject({
      code: "itsaplan_not_connected",
    });
    expect(net.sent).toEqual([]);
  });

  it("changing the saved URL and key leaves no client sending either key to the other URL", async () => {
    const oldFake = new FakeItsaplan();
    const newFake = new FakeItsaplan({ key: NEW_KEY });
    const net = network({ [FAKE_ITSAPLAN_URL]: oldFake, [OTHER_URL]: newFake });
    let settings: Settings = {
      ...defaultSettings(),
      integrations: { itsaplan: { baseUrl: FAKE_ITSAPLAN_URL } },
    };
    // A keychain whose write takes a while, so requests can run in the middle of a save.
    const secrets = new MemorySecretStore();
    await secrets.set("itsaplan.token", oldFake.key);
    let midSave: Promise<unknown> = Promise.resolve();
    const slowSecrets: SecretStore = {
      backend: "memory",
      get: (name) => secrets.get(name),
      delete: (name) => secrets.delete(name),
      set: async (name, value) => {
        await secrets.set(name, value);
        // The keychain holds the new key while the settings still name the old URL.
        midSave = Promise.allSettled([
          tracker.sync(oldProject, CURSOR),
          tracker.sync(newProject, CURSOR),
        ]);
        await midSave;
      },
    };
    const tracker = new ItsaplanTracker({
      secrets: slowSecrets,
      savedBaseUrl: () => settings.integrations.itsaplan.baseUrl,
      fetch: net.fetch,
    });
    const connection = new ItsaplanConnection({
      secrets: slowSecrets,
      settings: {
        get: () => settings,
        update: (patch) => {
          settings = {
            ...settings,
            integrations: {
              itsaplan: { ...settings.integrations.itsaplan, ...patch.integrations?.itsaplan },
            },
          } as Settings;
          return settings;
        },
      },
      store: { append: () => [] },
      onKeyChanging: () => tracker.keyChanging(),
      onKeyChanged: () => tracker.invalidateKey(),
      fetch: net.fetch,
    });
    const oldProject = projectAt(oldFake, FAKE_ITSAPLAN_URL);
    const newProject = projectAt(newFake, OTHER_URL);

    // Before: the old project works and its client caches the old key.
    await tracker.sync(oldProject, CURSOR);
    net.sent.length = 0;

    await connection.save({ baseUrl: OTHER_URL, key: NEW_KEY });
    const during = (await midSave) as PromiseSettledResult<unknown>[];
    expect(during.map((r) => r.status)).toEqual(["rejected", "rejected"]);

    await expect(tracker.sync(oldProject, CURSOR)).rejects.toMatchObject({
      code: "itsaplan_url_mismatch",
    });
    await tracker.sync(newProject, CURSOR);

    const fromTracker = net.sent.filter((s) => s.path !== "/me" && s.path !== "/teams");
    expect(fromTracker.length).toBeGreaterThan(0);
    expect(fromTracker.every((s) => s.origin === OTHER_URL && s.key === NEW_KEY)).toBe(true);
    expect(net.sent.some((s) => s.origin === FAKE_ITSAPLAN_URL)).toBe(false);
    expect(net.sent.some((s) => s.key === oldFake.key)).toBe(false);
  });
});

describe("tracker sync of an itsaplan project (CDEN-108, default setup)", () => {
  it("replays an old tracker config and syncs it when its URL is the saved one", async () => {
    const env = createGithubEnv();
    const fake = new FakeItsaplan();
    fake.addIssue({ title: "Old project", author: "ann" });
    const net = network({ [FAKE_ITSAPLAN_URL]: fake });
    const realFetch = globalThis.fetch;
    globalThis.fetch = net.fetch;
    try {
      await env.secrets.set("itsaplan.token", fake.key);
      // A tracker config as PR B stored it, with the URL's trailing slash.
      const project = Project.parse({
        ...env.localProject,
        tracker: { ...itsaplanTracker(fake), baseUrl: `${FAKE_ITSAPLAN_URL}/` },
      });
      env.store.append([{ type: "project.updated", sessionId: null, payload: { project } }]);
      await env.service.trackerSync.syncProject(project.id);
      expect(env.service.data.issues(project.id, "all").map((i) => i.title)).toEqual([
        "Old project",
      ]);

      // The saved URL moves elsewhere: the project's sync fails closed, visibly, with no request.
      env.itsaplanBaseUrl = OTHER_URL;
      net.sent.length = 0;
      await expect(env.service.trackerSync.syncProject(project.id)).rejects.toMatchObject({
        code: "itsaplan_url_mismatch",
      });
      expect(net.sent).toEqual([]);
      // The project's sync status says why (the UI shows `lastError`).
      expect(env.service.data.trackerState(project.id).lastError).toContain(
        "Settings → Integrations",
      );
    } finally {
      globalThis.fetch = realFetch;
      await env.close();
    }
  });
});

/**
 * CDEN-109: Settings → Integrations at the saved URL with the old key, a tracker, and a keychain
 * that syncs both projects on every key write, as if they ran in the middle of the save.
 */
async function rig(opts: { failAppend?: boolean } = {}) {
  const oldFake = new FakeItsaplan();
  const newFake = new FakeItsaplan({ key: NEW_KEY });
  const net = network({ [FAKE_ITSAPLAN_URL]: oldFake, [OTHER_URL]: newFake });
  let settings: Settings = {
    ...defaultSettings(),
    integrations: { itsaplan: { baseUrl: FAKE_ITSAPLAN_URL } },
  };
  const keychain = new MemorySecretStore();
  await keychain.set("itsaplan.token", oldFake.key);
  const midSave: PromiseSettledResult<unknown>[] = [];
  const secrets: SecretStore = {
    backend: "memory",
    get: (name) => keychain.get(name),
    delete: (name) => keychain.delete(name),
    set: async (name, value) => {
      await keychain.set(name, value);
      // A real keychain write takes a turn of the event loop: another save can run meanwhile.
      await new Promise((resolve) => setImmediate(resolve));
      midSave.push(
        ...(await Promise.allSettled([
          tracker.sync(oldProject, CURSOR),
          tracker.sync(newProject, CURSOR),
        ])),
      );
    },
  };
  const tracker = new ItsaplanTracker({
    secrets,
    savedBaseUrl: () => settings.integrations.itsaplan.baseUrl,
    fetch: net.fetch,
  });
  const connection = new ItsaplanConnection({
    secrets,
    settings: {
      get: () => settings,
      update: (patch) => {
        settings = {
          ...settings,
          integrations: {
            itsaplan: { ...settings.integrations.itsaplan, ...patch.integrations?.itsaplan },
          },
        } as Settings;
        return settings;
      },
    },
    store: {
      append: () => {
        if (opts.failAppend) throw new Error("disk full");
        return [];
      },
    },
    onKeyChanging: () => tracker.keyChanging(),
    onKeyChanged: () => tracker.invalidateKey(),
    fetch: net.fetch,
  });
  const oldProject = projectAt(oldFake, FAKE_ITSAPLAN_URL);
  const newProject = projectAt(newFake, OTHER_URL);
  /** Every tracker request carried the key of the itsaplan it went to. */
  const keysMatchUrls = () =>
    net.sent
      .filter((s) => s.path !== "/me" && s.path !== "/teams")
      .every((s) => s.key === (s.origin === OTHER_URL ? NEW_KEY : oldFake.key));
  return {
    tracker,
    connection,
    net,
    midSave,
    keychain,
    oldFake,
    oldProject,
    newProject,
    keysMatchUrls,
    savedUrl: () => settings.integrations.itsaplan.baseUrl,
  };
}

const heldUntilDone = (results: PromiseSettledResult<unknown>[]) =>
  results.length > 0 &&
  results.every(
    (r) =>
      r.status === "rejected" && (r.reason as { code?: string }).code === "itsaplan_reconnecting",
  );

describe("the itsaplan key hold across saves (CDEN-109)", () => {
  it("overlapping saves hold requests until the last one is done and keep key and URL paired", async () => {
    const r = await rig();
    await Promise.all([
      r.connection.save({ baseUrl: OTHER_URL, key: NEW_KEY }),
      r.connection.save({ baseUrl: FAKE_ITSAPLAN_URL, key: r.oldFake.key }),
    ]);
    // Two key writes, each with both projects held, and the later save wins whole.
    expect(r.midSave).toHaveLength(4);
    expect(heldUntilDone(r.midSave)).toBe(true);
    expect([await r.keychain.get("itsaplan.token"), r.savedUrl()]).toEqual([
      r.oldFake.key,
      FAKE_ITSAPLAN_URL,
    ]);
    await r.tracker.sync(r.oldProject, CURSOR);
    expect(r.keysMatchUrls()).toBe(true);
  });

  it("a disconnect during a save waits for it, and the requests stay held until the save is done", async () => {
    const r = await rig();
    const save = r.connection.save({ baseUrl: OTHER_URL, key: NEW_KEY });
    const disconnect = r.connection.disconnect();
    await expect(save).resolves.toMatchObject({ baseUrl: OTHER_URL, keySet: true });
    await expect(disconnect).resolves.toMatchObject({ baseUrl: OTHER_URL, keySet: false });
    expect(heldUntilDone(r.midSave)).toBe(true);
    expect(await r.keychain.get("itsaplan.token")).toBeNull();
    await expect(r.tracker.sync(r.newProject, CURSOR)).rejects.toMatchObject({
      code: "itsaplan_not_connected",
    });
    expect(r.keysMatchUrls()).toBe(true);
  });

  it("a save whose URL step fails puts the previous key and URL back before releasing the hold", async () => {
    const r = await rig({ failAppend: true });
    await expect(r.connection.save({ baseUrl: OTHER_URL, key: NEW_KEY })).rejects.toThrow(
      "disk full",
    );
    expect(heldUntilDone(r.midSave.slice(0, 2))).toBe(true);
    expect([await r.keychain.get("itsaplan.token"), r.savedUrl()]).toEqual([
      r.oldFake.key,
      FAKE_ITSAPLAN_URL,
    ]);
    // The hold is over and the old pair works; the new key never reached the old URL.
    r.net.sent.length = 0;
    await r.tracker.sync(r.oldProject, CURSOR);
    expect(r.net.sent.length).toBeGreaterThan(0);
    expect(r.keysMatchUrls()).toBe(true);
    expect(r.net.sent.some((s) => s.key === NEW_KEY && s.origin !== OTHER_URL)).toBe(false);
  });
});

describe("sameUrl (CDEN-109)", () => {
  it("treats host case, a default port and trailing slashes as the same URL, both ways", () => {
    const same: [string, string][] = [
      ["https://Plan.Example.com/api", "https://plan.example.com/api/"],
      ["https://plan.example.com:443/api", "https://plan.example.com/api"],
      ["http://plan.example.com:80", "http://plan.example.com/"],
    ];
    for (const [a, b] of same) {
      expect(sameUrl(a, b)).toBe(true);
      expect(sameUrl(b, a)).toBe(true);
    }
  });

  it("fails closed for a different host, port, scheme, path or an unparsable URL", () => {
    const different: [string, string][] = [
      ["https://plan.example.com/api", "https://evil.example.com/api"],
      ["https://plan.example.com/api", "https://plan.example.com.evil.test/api"],
      ["https://plan.example.com/api", "https://plan.example.com:8443/api"],
      ["https://plan.example.com/api", "http://plan.example.com/api"],
      ["https://plan.example.com/api", "https://plan.example.com/other"],
      ["not a url", "not a url"],
      // Every non-http(s) URL has the origin "null" (CDEN-111).
      ["foo://a/x", "bar://b/x"],
    ];
    for (const [a, b] of different) {
      expect(sameUrl(a, b)).toBe(false);
      expect(sameUrl(b, a)).toBe(false);
    }
  });
});
