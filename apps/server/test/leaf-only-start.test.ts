import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type ProviderInfo,
  Settings,
  StartSessionRequest,
  type StartSessionRequestInit,
  type TrackerIssue,
} from "@codeden/contracts";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { EventStore } from "../src/events/store";
import { conflictRoutes } from "../src/routes/orchestration";
import { sessionRoutes } from "../src/routes/sessions";
import { errorResponse } from "../src/routes/validate";
import { ArtifactService } from "../src/services/artifacts";
import type { AppServices } from "../src/services/container";
import { FACTORY_STARTER } from "../src/services/factory/starter";
import { InboxService } from "../src/services/inbox-service";
import { Outbox } from "../src/services/sessions/outbox";
import { SessionRepo } from "../src/services/sessions/repo";
import { SessionService, type SessionServiceDeps } from "../src/services/sessions/session-service";
import { epicRefusal, isEpic } from "../src/services/trackers/epics";
import { removeTree } from "./support/remove-tree";

/**
 * Derived epics and leaf-only building (FR-L2, FR-L3): an issue with children is an epic, never
 * stored as one; a session start on an epic is refused with words for the PM, while a session
 * already running when its issue gains children carries on. GitHub issues (no child count) are
 * never epics (NFR-3).
 */

const PROJECT = "p1";
const fake = { id: "fake", name: "Fake", ready: true, models: [], capabilities: {} };

let dir: string;
let database: Database;
let repo: SessionRepo;
let sessions: SessionService;
let issues: Map<number, TrackerIssue>;

function issue(number: number, over: Partial<TrackerIssue> = {}): TrackerIssue {
  const it: TrackerIssue = {
    projectId: PROJECT,
    tracker: "itsaplan",
    number,
    key: `CDEN-${number}`,
    title: `Issue ${number}`,
    state: "open",
    url: `https://plan.example/CDEN-${number}`,
    labels: [],
    author: "marty",
    body: null,
    comments: 0,
    createdAt: null,
    updatedAt: new Date().toISOString(),
    closedAt: null,
    sessionIds: [],
    childCount: 0,
    openChildCount: 0,
    ...over,
  };
  issues.set(number, it);
  return it;
}

const start = (number: number, over: Partial<StartSessionRequestInit> = {}) =>
  sessions.start(
    StartSessionRequest.parse({
      projectId: PROJECT,
      provider: "fake",
      purpose: `Build #${number}`,
      issue: { number, url: `https://plan.example/CDEN-${number}` },
      startedBy: { kind: "pm" },
      input: { text: "go" },
      ...over,
    }),
  );

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "codeden-leaf-only-"));
  database = openDatabase(":memory:");
  const store = new EventStore(database.db);
  repo = new SessionRepo(database.db, store);
  issues = new Map();
  sessions = new SessionService({
    repo,
    projects: {
      get: () => ({ id: PROJECT, path: dir, defaultProvider: null, archivedAt: null }),
    },
    runner: { providers: () => [fake as unknown as ProviderInfo], isConnected: () => true },
    settings: { get: () => Settings.parse({}) },
    launcher: { launch: vi.fn(async () => {}) },
    inbox: new InboxService(database.db, store, () => async () => undefined),
    outbox: new Outbox(database.db, store),
    artifacts: new ArtifactService(database.db, store, join(dir, "artifacts")),
    trackerIssue: (_projectId: string, number: number) => issues.get(number),
  } as unknown as SessionServiceDeps);
});

afterEach(async () => {
  database.close();
  await removeTree(dir);
});

describe("isEpic (FR-L2)", () => {
  it("is derived from the child count alone; the Epic type is informational", () => {
    expect(isEpic({ childCount: 2 })).toBe(true);
    expect(isEpic({ childCount: 0 })).toBe(false);
    // A GitHub issue carries no child count.
    expect(isEpic({})).toBe(false);
    expect(isEpic(null)).toBe(false);
    // Typed Epic in the tracker, but no children: a leaf.
    expect(isEpic(issue(4, { typeName: "Epic", childCount: 0 }))).toBe(false);
  });

  it("words the refusal for the PM", () => {
    expect(epicRefusal({ number: 7, key: "CDEN-7", childCount: 3 })).toMatch(
      /^CDEN-7 is an epic \(3 subtasks\): only leaves are built/,
    );
    expect(epicRefusal({ number: 7, key: "CDEN-7", childCount: 0 })).toBeNull();
  });
});

describe("session starts on epics (FR-L3)", () => {
  it("refuses a start on an epic, for the PM, the user and automations alike", async () => {
    issue(5, { childCount: 2, openChildCount: 1 });
    for (const kind of ["pm", "user", "automation"] as const) {
      await expect(start(5, { startedBy: { kind } })).rejects.toMatchObject({
        status: 409,
        code: "issue_is_epic",
        message: expect.stringMatching(/CDEN-5 is an epic \(2 subtasks\)/),
      });
    }
    expect(repo.list({ projectId: PROJECT })).toHaveLength(0);
  });

  it("starts a leaf, a GitHub issue and the factory's own sessions", async () => {
    issue(6);
    issue(8, { tracker: "github", key: "#8", childCount: undefined, openChildCount: undefined });
    issue(9, { childCount: 1 });
    await expect(start(6)).resolves.toMatchObject({ status: "started" });
    await expect(start(8)).resolves.toMatchObject({ status: "started" });
    // The factory parks its own items (factory/hold.ts) rather than being refused here.
    await expect(start(9, { startedBy: FACTORY_STARTER })).resolves.toMatchObject({
      status: "started",
    });
  });

  it("refuses the factory starter from API callers, so they can't skip the epic rule (CDEN-167)", async () => {
    issue(9, { childCount: 1 });
    const resolve = vi.fn();
    const services = {
      sessions,
      sessionRepo: repo,
      orchestration: { conflicts: { resolve, closeReplaced: vi.fn() } },
    } as unknown as AppServices;
    const app = new Hono()
      .route("/api/sessions", sessionRoutes(services, "token"))
      .route("/api/conflicts", conflictRoutes(services))
      .onError((error, c) => errorResponse(error, c));
    const body = {
      projectId: PROJECT,
      provider: "fake",
      purpose: "Build #9",
      issue: { number: 9, url: "https://plan.example/CDEN-9" },
      startedBy: FACTORY_STARTER,
      input: { text: "go" },
    };
    const post = (path: string, json: unknown) =>
      app.request(path, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(json),
      });

    const res = await post("/api/sessions", body);
    expect(res.status).toBe(400);
    expect(await res.json()).toMatchObject({ error: { code: "reserved_starter" } });
    expect(repo.list({ projectId: PROJECT })).toHaveLength(0);

    // A conflict's replacement start is the client's too.
    const resolved = await post("/api/conflicts/c1/resolve", {
      resolution: "force",
      reason: "go",
      start: body,
    });
    expect(resolved.status).toBe(400);
    expect(resolve).not.toHaveBeenCalled();
  });

  it("lets a running session finish when its issue gains children, then treats it as an epic", async () => {
    const leaf = issue(10);
    const res = await start(10);
    expect(res.status).toBe("started");
    const id = res.status === "started" ? res.sessionId : "";

    leaf.childCount = 2;
    leaf.openChildCount = 2;
    // Nothing touches the running session.
    expect(repo.get(id).status).not.toBe("stopped");
    // The next start on it is refused: it is an epic now.
    await expect(
      start(10, { conflict: { resolution: "force", reason: "again" } }),
    ).rejects.toMatchObject({ code: "issue_is_epic" });
  });

  it("builds an epic again once all its children are removed", async () => {
    const epic = issue(11, { childCount: 1, openChildCount: 1 });
    await expect(start(11)).rejects.toMatchObject({ code: "issue_is_epic" });
    epic.childCount = 0;
    epic.openChildCount = 0;
    await expect(start(11)).resolves.toMatchObject({ status: "started" });
  });
});
