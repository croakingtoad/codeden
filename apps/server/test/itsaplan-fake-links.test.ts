import { describe, expect, it } from "vitest";
import { MemorySecretStore } from "../src/services/secrets";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { FAKE_ITSAPLAN_URL, FakeItsaplan, itsaplanProject } from "./fakes/itsaplan";

/**
 * CDEN-254: the fake reports a posted `blocked_by` link the way itsaplan does (a `blocks` link
 * from the blocker), so an issue created with `blockedBy` syncs with its blocker.
 */
describe("FakeItsaplan blocked_by links (CDEN-254)", () => {
  it("syncs an issue created with blockedBy as blocked by its blocker", async () => {
    const fake = new FakeItsaplan();
    const secrets = new MemorySecretStore();
    void secrets.set("itsaplan.token", fake.key);
    const tracker = new ItsaplanTracker({
      secrets,
      savedBaseUrl: () => FAKE_ITSAPLAN_URL,
      fetch: fake.fetch,
    });
    const project = itsaplanProject(fake);
    const blocker = fake.addIssue({ title: "Schema" });
    const blockerKey = `${fake.projectKey}-${blocker.sequenceNumber}`;

    const created = await tracker.createIssue(project, {
      title: "API",
      body: "",
      labels: [],
      blockedBy: [blockerKey],
    });
    const { issues } = await tracker.sync(project, null);

    expect(issues.find((i) => i.key === created.key)).toMatchObject({
      blockedBy: [blockerKey],
      issueLinks: [{ from: blockerKey, to: created.key, kind: "blocks" }],
    });
  });
});
