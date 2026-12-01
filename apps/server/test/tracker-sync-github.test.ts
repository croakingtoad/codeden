import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { trackerSyncState } from "../src/db/schema";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

let env: GithubEnv;
const P = "p-gh";

beforeEach(() => {
  env = createGithubEnv();
});
afterEach(() => env.close());

describe("GitHub issues through TrackerSync", () => {
  it("polls an idle repository with one conditional request (the A01 baseline)", async () => {
    env.gh.addIssue({ title: "Bug" });
    await env.service.syncNow(P); // first import
    await env.service.syncNow(P); // the listing's ETag is stored
    const from = env.gh.requests.length;
    const events = env.events.length;
    for (let i = 0; i < 4; i++) await env.service.syncNow(P);
    const idle = env.gh.requests.slice(from);
    expect(idle).toHaveLength(4);
    for (const r of idle) expect(r).toMatchObject({ method: "GET", status: 304 });
    expect(idle.every((r) => r.path.endsWith("/issues"))).toBe(true);
    expect(env.events.length).toBe(events);
  });

  it("keeps the cursor of a project synced before the tracker seam", async () => {
    env.gh.addIssue({ title: "Bug" });
    await env.service.syncNow(P);
    await env.service.syncNow(P);
    // A database from before the seam: the cursor and ETag live only in github_sync_state.
    const state = env.service.data.trackerState(P);
    const cursor = JSON.parse(state.cursor ?? "{}") as { since: string; etag: string };
    expect(cursor.etag).toBeTruthy();
    env.db.db.delete(trackerSyncState).where(eq(trackerSyncState.projectId, P)).run();
    const github = env.service.data.syncState(P);
    env.service.data.saveSyncState(P, {
      ...github,
      since: cursor.since,
      etags: { [`issues?since=${cursor.since}`]: cursor.etag },
    });

    const from = env.gh.requests.length;
    const events = env.events.length;
    await env.service.syncNow(P);
    expect(env.gh.requests.slice(from)).toMatchObject([{ method: "GET", status: 304 }]);
    expect(env.events.length).toBe(events);
    expect(env.service.data.trackerState(P)).toMatchObject({
      tracker: "github",
      baselineAt: github.baselineAt,
    });
  });
});
