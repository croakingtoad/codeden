import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * CDEN-46: `/api/sessions/:id/github` carries the session's issue from the projection, so the
 * session header can say where it sits (`part of CDEN-10 · Cycle 2`). Only the same issue (by
 * key) is returned: a project that changed trackers may reuse its number for another issue.
 */

let env: GithubEnv;
const P = "p-gh";

beforeEach(() => {
  env = createGithubEnv();
});
afterEach(() => env.close());

describe("session tracker issue (CDEN-46)", () => {
  it("returns the projected issue of the session, by key", async () => {
    const bug = env.gh.addIssue({ title: "Bug" });
    await env.service.syncNow(P);
    const url = `https://github.com/octo/app/issues/${bug.number}`;
    const session = env.addSession({ issue: { number: bug.number, url } });

    const { trackerIssue } = await env.service.sessionGithub(session.id);
    expect(trackerIssue).toMatchObject({ key: `#${bug.number}`, title: "Bug" });
    // GitHub has no hierarchy: none of the lifecycle fields the header reads.
    expect(trackerIssue?.parentKey).toBeUndefined();
    expect(trackerIssue?.phase).toBeUndefined();
  });

  it("is null for another tracker's issue with the same number, and without an issue", async () => {
    const bug = env.gh.addIssue({ title: "Bug" });
    await env.service.syncNow(P);
    const other = env.addSession({
      issue: { number: bug.number, url: "https://plan.example.com/i/1", key: `CDEN-${bug.number}` },
    });
    expect((await env.service.sessionGithub(other.id)).trackerIssue).toBeNull();
    const none = env.addSession({ issue: null });
    expect((await env.service.sessionGithub(none.id)).trackerIssue).toBeNull();
  });
});
