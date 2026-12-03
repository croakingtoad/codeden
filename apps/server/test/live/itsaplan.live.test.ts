/**
 * Live itsaplan check of the adapter (CDEN-29, FR-I6): sync + create + comment + status against
 * a real itsaplan. Opt-in, and needs a THROWAWAY project: creating issues in a real project can
 * start agent runs there.
 *   ITSAPLAN_LIVE=1 ITSAPLAN_BASE_URL=http://127.0.0.1:3000 ITSAPLAN_TOKEN=<api key> \
 *   ITSAPLAN_PROJECT=<throwaway project key> pnpm exec vitest run apps/server/test/live/itsaplan
 * `ITSAPLAN_BASE_URL` is the API base (where `GET /me` answers). The test creates one issue,
 * comments on it, moves it through started → completed → canceled, then archives it.
 */
import { randomBytes } from "node:crypto";
import type { Project } from "@codeden/contracts";
import { afterAll, describe, expect, it } from "vitest";
import { MemorySecretStore } from "../../src/services/secrets";
import { ItsaplanClient } from "../../src/services/trackers/itsaplan/client";
import { ItsaplanTracker } from "../../src/services/trackers/itsaplan/tracker";
import type { TrackerRef } from "../../src/services/trackers/types";

const env = process.env;
const LIVE = env.ITSAPLAN_LIVE === "1";
const baseUrl = env.ITSAPLAN_BASE_URL ?? "";
const projectKey = env.ITSAPLAN_PROJECT ?? "";

describe.skipIf(!LIVE)("itsaplan live (ITSAPLAN_LIVE=1)", () => {
  const secrets = new MemorySecretStore();
  const client = new ItsaplanClient({ secrets, baseUrl: baseUrl || "http://unset" });
  const tracker = new ItsaplanTracker({ secrets, savedBaseUrl: () => baseUrl });
  let created: { id: number; ref: TrackerRef } | null = null;

  afterAll(async () => {
    if (!created) return;
    // Archiving takes the issue off the board; it can be restored or deleted from the archive.
    await client.post(`/projects/${encodeURIComponent(projectKey)}/issues/bulk/archive`, {
      ids: [created.id],
    });
  });

  it("syncs, creates, comments and moves an issue", async () => {
    if (!baseUrl || !env.ITSAPLAN_TOKEN || !projectKey) {
      throw new Error("Set ITSAPLAN_BASE_URL, ITSAPLAN_TOKEN and ITSAPLAN_PROJECT");
    }
    await secrets.set("itsaplan.token", env.ITSAPLAN_TOKEN);
    const me = await client.get<{ user: { id: string; username: string } }>("/me");
    const project = {
      id: "p-live",
      name: "itsaplan live",
      tracker: {
        kind: "itsaplan",
        baseUrl,
        projectKey,
        identity: { itsaplanUserId: me.user.id, username: me.user.username, actsAs: "pm" },
        missingLabels: "skip",
      },
    } as Project;

    const baseline = await tracker.sync(project, null);
    expect(baseline.changed).toBe(true);
    const idle = await tracker.sync(project, baseline.cursor);
    expect(idle.changed).toBe(false);

    const title = `codeden live ${randomBytes(4).toString("hex")}`;
    const issue = await tracker.createIssue(project, { title, body: "Live test", labels: [] });
    const ref = { number: issue.number, key: issue.key };
    created = { id: Number(issue.externalId), ref };
    expect(issue).toMatchObject({ title, state: "open", tracker: "itsaplan" });
    expect((await tracker.issueAuthor(project, ref)).login).toBe(me.user.username);

    const next = await tracker.sync(project, idle.cursor);
    expect(next.changed).toBe(true);
    expect(next.issues.map((i) => i.key)).toContain(issue.key);

    const posted = await tracker.comment(project, ref, "Live comment");
    expect(posted.url).toMatch(/^https?:\/\//);
    expect((await tracker.newComments(project, ref, 0)).map((c) => c.body)).toEqual([
      "Live comment",
    ]);

    await tracker.setStatus(project, ref, "started");
    expect((await tracker.getIssue(project, ref)).state).toBe("open");
    await tracker.setStatus(project, ref, "completed");
    expect(await tracker.getIssue(project, ref)).toMatchObject({
      state: "closed",
      stateReason: "completed",
    });
    await tracker.setStatus(project, ref, "canceled");
    expect(await tracker.getIssue(project, ref)).toMatchObject({
      state: "closed",
      stateReason: "not_planned",
    });
  });
});
