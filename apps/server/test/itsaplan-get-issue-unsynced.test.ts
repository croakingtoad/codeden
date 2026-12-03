import { describe, expect, it } from "vitest";
import { MemorySecretStore } from "../src/services/secrets";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { unsyncedRef } from "../src/services/trackers/refs";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanProject } from "./fakes/itsaplan";

/**
 * CDEN-122: `getIssue` of an itsaplan issue the projection lacks gets the `#N` placeholder ref.
 * It fetches by number and goes on with the issue's own key, so the author and comments load
 * instead of failing on "Not an itsaplan key".
 */
describe("ItsaplanTracker.getIssue of an issue not synced yet", () => {
  it("reads the issue, its author and comments by the key the GET returns", async () => {
    const fake = new FakeItsaplan();
    const issue = fake.addIssue({ title: "Not synced yet", author: "ann" });
    fake.addComment(issue.id, "bob", "First");
    const secrets = new MemorySecretStore();
    await secrets.set("itsaplan.token", fake.key);
    const tracker = new ItsaplanTracker({
      secrets,
      savedBaseUrl: () => FAKE_ITSAPLAN_URL,
      fetch: (input, init) => fake.fetch(input, init),
    });

    const got = await tracker.getIssue(itsaplanProject(fake), unsyncedRef(issue.sequenceNumber));
    expect(got.key).toBe(`${fake.projectKey}-${issue.sequenceNumber}`);
    expect(got.title).toBe("Not synced yet");
    expect(got.author).toBe("ann");
    expect(got.recentComments.map((c) => c.body)).toEqual(["First"]);
    expect(got.recentComments[0]?.url).toContain(got.key);
  });

  it("answers 404 for a number the tracker does not have", async () => {
    const fake = new FakeItsaplan();
    const secrets = new MemorySecretStore();
    await secrets.set("itsaplan.token", fake.key);
    const tracker = new ItsaplanTracker({
      secrets,
      savedBaseUrl: () => FAKE_ITSAPLAN_URL,
      fetch: (input, init) => fake.fetch(input, init),
    });

    await expect(tracker.getIssue(itsaplanProject(fake), unsyncedRef(99))).rejects.toMatchObject({
      status: 404,
    });
  });
});
