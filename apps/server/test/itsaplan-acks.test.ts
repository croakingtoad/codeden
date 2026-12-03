import { describe, expect, it } from "vitest";
import { MemorySecretStore } from "../src/services/secrets";
import { ItsaplanUnreadableError } from "../src/services/trackers/itsaplan/connection";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanProject } from "./fakes/itsaplan";

/**
 * CDEN-237: the run and chat acks itsaplan answers are read through a schema. A body that doesn't
 * match is an error (the caller logs it and counts a failed call), never "not canceled".
 */

/** A tracker whose every request is answered with `body`. */
async function answering(body: unknown) {
  const project = itsaplanProject(new FakeItsaplan());
  const secrets = new MemorySecretStore();
  await secrets.set("itsaplan.token", "key");
  const tracker = new ItsaplanTracker({
    secrets,
    savedBaseUrl: () => FAKE_ITSAPLAN_URL,
    fetch: async () => Response.json(body),
  });
  return { tracker, project };
}

describe("itsaplan run and chat acks (CDEN-237)", () => {
  it("reads well-formed acks", async () => {
    const { tracker, project } = await answering({ canceled: true, nextOffset: 3 });
    await expect(tracker.heartbeatRun(project, 1, 1)).resolves.toEqual({ canceled: true });
    await expect(
      tracker.runEvents(project, 1, { attempt: 1, offset: 0, events: [] }),
    ).resolves.toEqual({ canceled: true, nextOffset: 3 });
    await expect(tracker.chatHeartbeat(project, 2)).resolves.toEqual({ canceled: true });
    await expect(tracker.chatEvents(project, 2, [])).resolves.toEqual({ canceled: true });
  });

  it.each([{}, { canceled: "no" }, "<html>Bad gateway</html>", null])(
    "rejects a malformed run ack: %j",
    async (body) => {
      const { tracker, project } = await answering(body);
      await expect(tracker.heartbeatRun(project, 1, 1)).rejects.toBeInstanceOf(
        ItsaplanUnreadableError,
      );
    },
  );

  it("rejects a run events ack without its next offset", async () => {
    const { tracker, project } = await answering({ canceled: false });
    await expect(
      tracker.runEvents(project, 1, { attempt: 1, offset: 0, events: [] }),
    ).rejects.toBeInstanceOf(ItsaplanUnreadableError);
  });

  it("rejects a malformed chat ack", async () => {
    const { tracker, project } = await answering({});
    await expect(tracker.chatHeartbeat(project, 2)).rejects.toBeInstanceOf(ItsaplanUnreadableError);
    await expect(tracker.chatEvents(project, 2, [])).rejects.toBeInstanceOf(
      ItsaplanUnreadableError,
    );
  });
});
