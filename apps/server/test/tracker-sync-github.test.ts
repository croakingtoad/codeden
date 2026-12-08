import type { Project } from "@codeden/contracts";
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

/** Run `act` once, while the next GitHub request to a path ending in `suffix` is in flight. */
function during(suffix: string, act: () => void): void {
  const requests = env.gh.requests;
  const push = requests.push.bind(requests);
  requests.push = (...added) => {
    if (added.some((r) => r.path.endsWith(suffix))) {
      requests.push = push;
      act();
    }
    return push(...added);
  };
}

function updateProject(patch: Partial<Project>): void {
  const project = { ...env.githubProject, ...patch } as Project;
  env.store.append([{ type: "project.updated", sessionId: null, payload: { project } }]);
}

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

  it("saves nothing from a poll dropped by a move to itsaplan, so the PRs are re-imported", async () => {
    env.gh.addPr("feature");
    await env.service.syncNow(P);
    expect(env.service.data.prs(P, "all")).toHaveLength(1);

    during("/issues", () =>
      updateProject({
        tracker: {
          kind: "itsaplan",
          baseUrl: "https://plan.test",
          projectKey: "CDEN",
          identity: { itsaplanUserId: "u1", username: "codeden", actsAs: "pm" },
          missingLabels: "skip",
        },
      }),
    );
    await env.service.syncNow(P);
    expect(env.service.data.prs(P, "all")).toHaveLength(0);
    expect(env.service.data.syncState(P).baselineAt).toBeNull();
    expect(env.service.data.trackerState(P).tracker).toBeNull();

    // The next poll is a baseline again: the PR comes back without having changed. Sync now
    // syncs the new tracker too (CDEN-121), and this itsaplan isn't connected: its error surfaces.
    await expect(env.service.syncNow(P)).rejects.toThrow(/itsaplan/);
    expect(env.service.data.prs(P, "all")).toHaveLength(1);
  });

  it("lists a new origin from scratch after a poll dropped by the origin change", async () => {
    env.gh.addIssue({ title: "Bug" });
    await env.service.syncNow(P);
    expect(env.service.data.syncState(P).since).not.toBeNull();

    const { github } = env.githubProject as Extract<Project, { kind: "github" }>;
    during("/issues", () => updateProject({ github: { ...github, repo: "gadgets" } }));
    await env.service.syncNow(P);
    expect(env.service.data.syncState(P)).toMatchObject({ since: null, baselineAt: null });
    expect(env.service.data.trackerState(P).tracker).toBeNull();

    // The new repository's first listing is the silent baseline's, not one from the old `since`.
    const from = env.gh.requests.length;
    await env.service.syncNow(P).catch(() => undefined); // the fake knows only acme/widgets
    const [first] = env.gh.requests.slice(from);
    expect(first?.path).toBe("/repos/acme/gadgets/issues");
    expect(first?.query.get("since")).toBeNull();
    expect(first?.query.get("state")).toBe("open");
  });

  it("drops a poll whose origin changed and changed back while it listed (CDEN-79)", async () => {
    env.gh.addIssue({ title: "Bug" });
    env.gh.addPr("feature");
    await env.service.syncNow(P);
    expect(env.service.data.syncState(P).since).not.toBeNull();

    // The key ends where it started, but the reset in between wiped the issues, PRs and cursors.
    const { github } = env.githubProject as Extract<Project, { kind: "github" }>;
    during("/issues", () => {
      updateProject({ github: { ...github, repo: "gadgets" } });
      updateProject({ github });
    });
    await env.service.syncNow(P);
    expect(env.service.data.syncState(P)).toMatchObject({ since: null, baselineAt: null });
    expect(env.service.data.trackerState(P).tracker).toBeNull();
    expect(env.service.data.prs(P, "all")).toHaveLength(0);

    // The next poll is a baseline again and brings the PR back.
    await env.service.syncNow(P);
    expect(env.service.data.prs(P, "all")).toHaveLength(1);
  });
});
