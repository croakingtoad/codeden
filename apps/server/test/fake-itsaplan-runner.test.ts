import { expect, it } from "vitest";
import { FAKE_ITSAPLAN_URL, FakeItsaplan } from "./fakes/itsaplan";

/**
 * CDEN-253: the fake itsaplan answers runner calls on a finished run or chat answer as the real
 * server does (`runner/index.ts`, `runner/run-events.ts`, `chat/index.ts`): 404, since the work
 * is no longer leased. A stopped one still answers `canceled`. A replayed events batch answers the
 * stored trace's length as `nextOffset`.
 */

async function post(fake: FakeItsaplan, path: string, body: unknown = {}) {
  const res = await fake.fetch(`${FAKE_ITSAPLAN_URL}/api${path}`, {
    method: "POST",
    headers: { "x-api-key": fake.key, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: res.status === 204 ? null : await res.json() };
}

const event = (n: number) => ({ type: "TEXT_MESSAGE_CONTENT", delta: `${n}` });

it("answers 404 to heartbeats and events on a run that has its result", async () => {
  const fake = new FakeItsaplan();
  const runId = Number(fake.queueRun().id);
  await post(fake, "/agent-runs/claim");
  const events = { attempt: 1, offset: 0, events: [event(1)] };
  expect((await post(fake, `/agent-runs/${runId}/heartbeat`, { attempt: 1 })).status).toBe(200);
  expect((await post(fake, `/agent-runs/${runId}/events`, events)).status).toBe(200);

  await post(fake, `/agent-runs/${runId}/result`, { attempt: 1, status: "success", output: "ok" });
  expect(await post(fake, `/agent-runs/${runId}/heartbeat`, { attempt: 1 })).toEqual({
    status: 404,
    body: { error: "Run not found" },
  });
  expect(await post(fake, `/agent-runs/${runId}/events`, { ...events, offset: 1 })).toEqual({
    status: 404,
    body: { error: "Active run attempt not found" },
  });
  expect(fake.heartbeats).toHaveLength(1);
});

it("still answers canceled to a stopped run", async () => {
  const fake = new FakeItsaplan();
  const runId = Number(fake.queueRun().id);
  fake.canceledRuns.add(runId);
  expect(await post(fake, `/agent-runs/${runId}/heartbeat`, { attempt: 1 })).toEqual({
    status: 200,
    body: { canceled: true },
  });
});

it("answers canceled, not 404, to a stopped run that has also posted its result", async () => {
  const fake = new FakeItsaplan();
  const runId = Number(fake.queueRun().id);
  await post(fake, "/agent-runs/claim");
  fake.canceledRuns.add(runId);
  await post(fake, `/agent-runs/${runId}/result`, { attempt: 1, status: "success", output: "ok" });
  expect(await post(fake, `/agent-runs/${runId}/heartbeat`, { attempt: 1 })).toEqual({
    status: 200,
    body: { canceled: true },
  });
  expect(
    await post(fake, `/agent-runs/${runId}/events`, { attempt: 1, offset: 0, events: [event(1)] }),
  ).toEqual({ status: 200, body: { nextOffset: 0, truncated: false, canceled: true } });
});

it("answers the stored trace's length to a replayed events batch", async () => {
  const fake = new FakeItsaplan();
  const runId = Number(fake.queueRun().id);
  const path = `/agent-runs/${runId}/events`;
  await post(fake, path, { attempt: 1, offset: 0, events: [event(1), event(2), event(3)] });
  const replay = await post(fake, path, { attempt: 1, offset: 0, events: [event(1)] });
  expect(replay.body).toMatchObject({ nextOffset: 3, canceled: false });
  expect(fake.traces.get(`${runId}#1`)).toHaveLength(3);
});

it("answers 404 to heartbeats and events on a chat answer that has its result", async () => {
  const fake = new FakeItsaplan();
  const id = 77;
  expect((await post(fake, `/agent-chats/${id}/heartbeat`)).status).toBe(200);
  await post(fake, `/agent-chats/${id}/result`, { status: "success", output: "Hi" });
  expect(await post(fake, `/agent-chats/${id}/heartbeat`)).toEqual({
    status: 404,
    body: { error: "Message not found" },
  });
  expect(await post(fake, `/agent-chats/${id}/events`, { events: [event(1)] })).toEqual({
    status: 404,
    body: { error: "Message not found" },
  });
  expect(fake.chatHeartbeats).toEqual([id]);
});
