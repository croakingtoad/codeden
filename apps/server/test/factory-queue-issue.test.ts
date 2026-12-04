import { afterEach, expect, it } from "vitest";
import { mayAutoMerge } from "../src/services/factory/trust";
import { createFactoryEnv, type FactoryEnv } from "./support/factory-env";
import { runClockFrom } from "./support/test-clock";

/**
 * CDEN-235: an itsaplan run delegated an issue the factory already took in by itself (intake,
 * hold), whose item has no issue key. Queueing it records the key on that item, so the run
 * finds its work by key.
 */

let env: FactoryEnv;
afterEach(() => env?.close());

it("adds the run's issue key to a known item that has none", async () => {
  env = createFactoryEnv();
  const known = env.factory.data.createItem({
    projectId: env.project.id,
    workKey: "issue:7",
    title: "Fix the login",
    summary: "Logging in fails",
    source: "issue",
    stage: "building",
    issue: { number: 7, url: "https://x.test/7", title: "Fix the login" },
  });

  // An hour later: recording the key isn't progress, so the item keeps its `updatedAt`.
  const restoreClock = runClockFrom(Date.now() + 3_600_000);
  const item = await env.factory.queueIssue(env.project.id, {
    number: 7,
    url: "https://x.test/7",
    title: "Fix the login",
    key: "CDEN-7",
    summary: "Logging in fails",
  });

  restoreClock();

  expect(item.id).toBe(known.id);
  expect(item.stage).toBe("building");
  expect(item.updatedAt).toBe(known.updatedAt);
  expect(env.factory.item(env.project.id, known.id).updatedAt).toBe(known.updatedAt);
  expect(env.factory.item(env.project.id, known.id).issue).toEqual({
    number: 7,
    url: "https://x.test/7",
    title: "Fix the login",
    key: "CDEN-7",
  });
});

/**
 * CDEN-277: a delegated issue is trusted only when its author is a trusted author; any other
 * author's, or an unknown author's, is admitted, so a person merges the result.
 */
async function queue(number: number) {
  return env.factory.queueIssue(env.project.id, {
    number,
    url: `https://x.test/${number}`,
    title: "Fix the login",
    key: `CDEN-${number}`,
    summary: "Logging in fails",
  });
}

it("admits a delegated issue by an untrusted author, which never auto-merges", async () => {
  env = createFactoryEnv();
  const opened = env.gh.openIssue({ projectId: env.project.id, title: "x", author: "mallory" });

  const item = await queue(opened.number);

  expect(item.trust).toBe("admitted");
  expect(item.author).toBe("mallory");
  expect(mayAutoMerge(item, { autoMerge: true })).toBe(false);
});

it("trusts a delegated issue by a trusted author and records the author", async () => {
  env = createFactoryEnv();
  const opened = env.gh.openIssue({ projectId: env.project.id, title: "x", author: "codeden" });

  const item = await queue(opened.number);

  expect(item.trust).toBe("trusted");
  expect(item.author).toBe("codeden");
  expect(mayAutoMerge(item, { autoMerge: true })).toBe(true);
});

it("admits a delegated issue whose author is unknown", async () => {
  env = createFactoryEnv();

  const item = await queue(404);

  expect(item.trust).toBe("admitted");
  expect(item.author).toBeNull();
});
