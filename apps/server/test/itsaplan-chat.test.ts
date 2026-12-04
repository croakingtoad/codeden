import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultSettings, type Project, type RawEventEnvelope } from "@codeden/contracts";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { items } from "../src/db/schema";
import { MemorySecretStore } from "../src/services/secrets";
import { GithubIssuesTracker } from "../src/services/trackers/github/tracker";
import { ItsaplanChatRelay } from "../src/services/trackers/itsaplan/chat";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanProject } from "./fakes/itsaplan";
import { removeTree } from "./support/remove-tree";

/**
 * CDEN-60 (FR-R4): itsaplan chat messages are claimed, relayed to the PM, and the PM's answer
 * goes back to the itsaplan chat. Real tracker against the fake itsaplan; the PM is recorded.
 */

let dir: string;
let database: Database;
let fake: FakeItsaplan;
let tracker: ItsaplanTracker;
let projects: Project[];
let sent: Array<{ role: string; projectId: string | null; text: string }>;
let failFinish: number;
let relay: ItsaplanChatRelay;
/** The relay's clock; tests move it to cross the claim interval (60 s by default). */
let clock: number;
/** While set, itsaplan holds every claim (after taking the message) until it resolves. */
let claimHeld: Promise<void> | null;
/** While set, itsaplan answers every request 429 with this `retry-after` (seconds). */
let retryAfterS: number | null;
/** Requests itsaplan answered 429. */
let limitedCalls: number;
/** While set, a claim answered 429 is held (its `retry-after` already chosen) until it resolves. */
let limitedClaimHeld: Promise<void> | null;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "codeden-itsaplan-chat-"));
  database = openDatabase(join(dir, "codeden.db"));
  fake = new FakeItsaplan();
  const secrets = new MemorySecretStore();
  await secrets.set("itsaplan.token", fake.key);
  tracker = new ItsaplanTracker({
    secrets,
    savedBaseUrl: () => FAKE_ITSAPLAN_URL,
    fetch: async (input, init) => {
      if (retryAfterS === null) return fake.fetch(input, init);
      limitedCalls++;
      const retryAfter = String(retryAfterS);
      if (limitedClaimHeld && String(input).includes("/agent-chats/claim")) await limitedClaimHeld;
      return new Response("{}", { status: 429, headers: { "retry-after": retryAfter } });
    },
  });
  projects = [{ ...itsaplanProject(fake), archivedAt: null } as Project];
  sent = [];
  failFinish = 0;
  clock = 1_000_000;
  claimHeld = null;
  retryAfterS = null;
  limitedCalls = 0;
  limitedClaimHeld = null;
  relay = new ItsaplanChatRelay({
    db: database.db,
    projects: () => projects,
    settings: () => defaultSettings(),
    // The registry the server builds: claims follow `capabilities.runnerClaim` (FR-S2).
    trackers: new TrackerRegistry([tracker, new GithubIssuesTracker({} as never)]),
    tracker: () => ({
      claimChat: async (project) => {
        const body = await tracker.claimChat(project);
        if (claimHeld) await claimHeld;
        return body;
      },
      chatEvents: (project, id, events) => tracker.chatEvents(project, id, events),
      chatHeartbeat: (project, id) => tracker.chatHeartbeat(project, id),
      finishChat: async (project, id, result) => {
        if (failFinish-- > 0) throw new Error("itsaplan answered 503 (result)");
        return tracker.finishChat(project, id, result);
      },
    }),
    sendToRole: async (role, projectId, input) => {
      sent.push({ role, projectId, text: input.text });
    },
    enabled: () => true,
    now: () => clock,
  });
});

afterEach(async () => {
  database.close();
  await removeTree(dir);
});

const chatClaims = () => fake.requests.filter((r) => r === "POST /agent-chats/claim").length;

/** Queue a chat message in itsaplan (the shape of `ClaimChatResponse.message`). */
function queueChat(id: number, prompt = "What is blocked?"): void {
  fake.chatQueue.push({
    id,
    threadId: `thread-${id}`,
    prompt,
    systemPrompt: "You are in a chat with Marty.",
    attempts: 1,
    sessionId: null,
  });
}

/** The PM's turn that answers the last message sent to it ends with `answer`. */
function endTurn(answer: string, type = "agent.turn.completed"): void {
  const at = new Date().toISOString();
  const row = (id: string, position: number, data: { kind: string }) => ({
    sessionId: "pm-1",
    id,
    threadId: "t",
    turnId: "turn-1",
    position,
    kind: data.kind,
    status: "completed",
    data: data as never,
    createdAt: at,
    updatedAt: at,
  });
  database.db
    .insert(items)
    .values([
      row("u", 1, {
        kind: "user_message",
        input: { text: sent.at(-1)?.text, attachments: [] },
      } as never),
      row("a", 2, { kind: "assistant_message", text: answer } as never),
    ])
    .run();
  relay.onEvents([
    { type, sessionId: "pm-1", payload: { turnId: "turn-1" } },
  ] as unknown as RawEventEnvelope[]);
}

/** Make itsaplan hold claims until the returned function is called. */
function holdClaims(): () => void {
  let release = () => {};
  claimHeld = new Promise<void>((resolve) => {
    release = resolve;
  });
  return () => {
    claimHeld = null;
    release();
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 20; i++) await new Promise((r) => setTimeout(r, 0));
}

describe("ItsaplanChatRelay (FR-R4)", () => {
  it("claims a chat message, relays it to the PM and posts the PM's answer back", async () => {
    queueChat(7);
    await relay.tick();
    await settle();

    expect(chatClaims()).toBe(1);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ role: "pm", projectId: projects[0]?.id });
    expect(sent[0]?.text).toContain("What is blocked?");
    expect(sent[0]?.text).toContain("(itsaplan chat 7)");

    // While the PM works, each tick keeps the answer leased.
    await relay.tick();
    expect(fake.chatHeartbeats).toEqual([7]);

    endTurn("CDEN-12 waits on review.");
    await settle();
    expect(fake.chatEvents.get(7)?.map((e) => e.type)).toEqual([
      "RUN_STARTED",
      "TEXT_MESSAGE_START",
      "TEXT_MESSAGE_CONTENT",
      "TEXT_MESSAGE_END",
      "RUN_FINISHED",
    ]);
    expect(fake.chatEvents.get(7)?.[2]).toMatchObject({ delta: "CDEN-12 waits on review." });
    expect(fake.chatResults).toEqual([{ messageId: 7, status: "success" }]);

    // Done: nothing more is reported for it.
    await relay.tick();
    expect(fake.chatHeartbeats).toEqual([7]);
  });

  it("posts the result again on the next tick when the reply POST failed, without repeating the text", async () => {
    queueChat(8);
    await relay.tick();
    await settle();
    failFinish = 1;
    endTurn("All clear.");
    await settle();
    expect(fake.chatResults).toEqual([]);
    expect(fake.chatEvents.get(8)).toHaveLength(5);

    await relay.tick();
    expect(fake.chatResults).toEqual([{ messageId: 8, status: "success" }]);
    expect(fake.chatEvents.get(8)).toHaveLength(5);
  });

  it("reports a failed turn as a failed answer", async () => {
    queueChat(9);
    await relay.tick();
    await settle();
    endTurn("The provider failed.", "agent.turn.failed");
    await settle();
    expect(fake.chatEvents.get(9)?.map((e) => e.type)).toEqual(["RUN_STARTED", "RUN_ERROR"]);
    expect(fake.chatResults).toEqual([
      { messageId: 9, status: "failed", error: "The provider failed." },
    ]);
  });

  it("stops reporting an answer stopped in itsaplan", async () => {
    queueChat(10);
    await relay.tick();
    await settle();
    fake.canceledChats.add(10);
    await relay.tick();
    await relay.tick();
    expect(fake.chatHeartbeats).toEqual([10]);
  });

  it("claims nothing for GitHub projects (NFR-3) nor for an agent with an endpoint URL", async () => {
    projects = [
      { id: "p-gh", name: "GH", archivedAt: null, tracker: { kind: "github" } } as Project,
    ];
    await relay.tick();
    expect(chatClaims()).toBe(0);

    projects = [{ ...itsaplanProject(fake), archivedAt: null } as Project];
    fake.invocationUrl = "https://agent.example/hook";
    queueChat(11);
    await relay.tick();
    await settle();
    await relay.tick();
    expect(chatClaims()).toBe(1);
    expect(sent).toEqual([]);
    // The message waits in itsaplan, unclaimed.
    expect(fake.chatQueue).toHaveLength(1);
  });
});

describe("ItsaplanChatRelay claims (NFR-2, CDEN-236)", () => {
  it("opens no second claim for an agent while itsaplan still holds one", async () => {
    const release = holdClaims();
    await relay.tick();
    await settle();
    expect(chatClaims()).toBe(1);

    // Even past the interval: the held claim is the agent's only one.
    clock += 120_000;
    await relay.tick();
    await relay.tick();
    await settle();
    expect(chatClaims()).toBe(1);

    release();
    await settle();
  });

  it("claims at most once per interval", async () => {
    await relay.tick();
    await settle();
    expect(chatClaims()).toBe(1);

    clock += 59_000;
    await relay.tick();
    await settle();
    expect(chatClaims()).toBe(1);

    clock += 1_000;
    await relay.tick();
    await settle();
    expect(chatClaims()).toBe(2);
  });
});

describe("ItsaplanChatRelay stop (CDEN-238)", () => {
  it("does not ask the PM for a message itsaplan hands out after stop", async () => {
    queueChat(12);
    const release = holdClaims();
    await relay.tick();
    await settle();
    expect(chatClaims()).toBe(1);

    relay.stop();
    release();
    await settle();
    expect(sent).toEqual([]);
    // Nothing is reported for it: itsaplan hands it out again when its lease runs out.
    expect(fake.chatEvents.get(12)).toBeUndefined();
    expect(fake.chatResults).toEqual([]);
  });

  it("makes no new claims after stop", async () => {
    relay.stop();
    queueChat(13);
    await relay.tick();
    await settle();
    expect(chatClaims()).toBe(0);
    expect(fake.chatQueue).toHaveLength(1);
  });
});

describe("ItsaplanChatRelay rate limit (CDEN-258)", () => {
  it("waits out a 429's retry-after without dropping the chat or calling itsaplan", async () => {
    // The relay's clock must match the client's: `retry-after` is turned into a time from now.
    clock = Date.now();
    const start = clock;
    queueChat(9);
    await relay.tick();
    await settle();
    expect(sent).toHaveLength(1);

    retryAfterS = 20 * 60;
    endTurn("Waiting on review.");
    await settle();
    expect(limitedCalls).toBe(1);

    // More than MAX_FAILURES (10) ticks inside the limit: nothing goes out, nothing is dropped.
    for (let i = 0; i < 15; i++) {
      clock += 60_000;
      await relay.tick();
      await settle();
    }
    expect(limitedCalls).toBe(1);
    expect(fake.chatResults).toEqual([]);

    retryAfterS = null;
    clock = start + 20 * 60_000 + 1000;
    await relay.tick();
    await settle();
    expect(fake.chatEvents.get(9)).toHaveLength(5);
    expect(fake.chatResults).toEqual([{ messageId: 9, status: "success" }]);
  });

  it("keeps the later reset when a held claim's shorter 429 lands after a longer one (CDEN-265)", async () => {
    clock = Date.now();
    const start = clock;
    const project = projects[0];
    if (!project) throw new Error("no project");
    queueChat(11);
    await relay.tick();
    await settle();
    expect(sent).toHaveLength(1);

    // A long-held claim goes out and will come back 429 with a 60 s reset...
    let release = () => {};
    limitedClaimHeld = new Promise<void>((resolve) => {
      release = resolve;
    });
    retryAfterS = 60;
    const claim = relay.claimFor(project);
    await settle();
    // ...while posting the answer meets a 20-minute limit.
    retryAfterS = 20 * 60;
    endTurn("Nothing is blocked.");
    await settle();
    release();
    await claim;
    expect(limitedCalls).toBe(2);

    // Past the 60 s reset, inside the 20-minute one: itsaplan is not called.
    retryAfterS = null;
    clock = start + 2 * 60_000;
    await relay.tick();
    await settle();
    expect(fake.chatResults).toEqual([]);

    clock = start + 20 * 60_000 + 1000;
    await relay.tick();
    await settle();
    expect(fake.chatResults).toEqual([{ messageId: 11, status: "success" }]);
  });

  it("still drops a chat after 10 other failures in a row", async () => {
    queueChat(10);
    await relay.tick();
    await settle();
    failFinish = 100;
    endTurn("All clear.");
    await settle();
    for (let i = 0; i < 9; i++) await relay.tick();
    expect(failFinish).toBe(90);
    // Dropped: no further result is tried.
    await relay.tick();
    expect(failFinish).toBe(90);
    expect(fake.chatResults).toEqual([]);
  });
});
