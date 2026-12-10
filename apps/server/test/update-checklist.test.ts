import { join } from "node:path";
import type { GithubPr, InboxItem, Project, Session } from "@codeden/contracts";
import { ImageEngineRegistry } from "@codeden/providers";
import { afterEach, describe, expect, it } from "vitest";
import { codedenSystemPrompt } from "../src/mcp/prompt";
import { ensureHome } from "../src/paths";
import { type AppServices, createServices } from "../src/services/container";
import { PrFollowUp } from "../src/services/github/follow-up";
import { closingLines } from "../src/services/github/graphql";
import type { RunnerPort } from "../src/services/runner-port";
import { MemorySecretStore } from "../src/services/secrets";
import { ItsaplanTracker } from "../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../src/services/trackers/registry";
import type { TrackerRef } from "../src/services/trackers/types";
import { SettingsStore } from "../src/settings-store";
import {
  FAKE_ITSAPLAN_URL,
  FakeItsaplan,
  itsaplanProject,
  itsaplanTracker,
} from "./fakes/itsaplan";
import { sampleSession } from "./helpers";
import { createGithubEnv, type GithubEnv } from "./support/github-env";

/**
 * CDEN-44 (FR-L9, FR-W2): `update_checklist` ticks an issue's acceptance criteria through the
 * tracker's `setChecklistItem`, only where the tracker has checklists; the agent's brief tells it
 * to tick what it satisfied; and a merge that finds items still open takes the C05 path (left
 * started, one comment, one inbox item) instead of forcing the completion.
 */

const runner: RunnerPort = {
  isConnected: () => true,
  runnerId: () => "r1",
  providers: () => [],
  mcpProxyUrl: () => null,
  waitForConnection: async () => true,
  request: (async () => ({})) as RunnerPort["request"],
};

/** The adapter over the in-process fake itsaplan, signed in with the fake's key. */
function adapterOver(fake: FakeItsaplan): ItsaplanTracker {
  const secrets = new MemorySecretStore();
  void secrets.set("itsaplan.token", fake.key);
  return new ItsaplanTracker({ secrets, savedBaseUrl: () => FAKE_ITSAPLAN_URL, fetch: fake.fetch });
}

/** A started issue on the fake with checklist items `items`. */
function startedIssue(fake: FakeItsaplan, items: string[]): TrackerRef {
  const issue = fake.addIssue({ title: "Export to CSV", columnId: fake.column("started") });
  fake.addChecklist(issue.id, items);
  return { number: issue.sequenceNumber, key: `${fake.projectKey}-${issue.sequenceNumber}` };
}

describe("update_checklist (FR-L9)", () => {
  let env: GithubEnv;
  let services: AppServices;
  let project: Project;
  let fake: FakeItsaplan;

  function setup(onItsaplan = true): void {
    fake = new FakeItsaplan();
    env = createGithubEnv(onItsaplan ? { tracker: itsaplanTracker(fake) } : {});
    project = env.githubProject;
    const paths = ensureHome(join(env.dir, "home"));
    services = createServices({
      db: env.db.db,
      store: env.store,
      settings: new SettingsStore(paths.settings),
      paths,
      runner,
      secrets: new MemorySecretStore(),
      imageEngines: new ImageEngineRegistry([]),
      userHome: env.dir,
      github: { fetch: env.gh.fetch, baseUrl: "https://api.github.test" },
      automations: { rescanMs: 0 },
      ...(onItsaplan ? { trackers: new TrackerRegistry([adapterOver(fake)]) } : {}),
    });
  }

  function agentSession(issue: Session["issue"]): Session {
    const session: Session = {
      ...sampleSession,
      id: `s-${Math.random().toString(36).slice(2, 8)}`,
      projectId: project.id,
      role: "agent",
      status: "idle",
      cwd: env.dir,
      worktreePath: env.dir,
      branch: "codeden/task",
      baseBranch: "main",
      issue,
      pr: null,
    };
    services.sessionRepo.create(session, {
      workspaceMode: "worktree",
      workspaceFallback: null,
      forced: null,
      queuedBehind: [],
    });
    return session;
  }

  /** The tool's text, or its error text (a refusal comes back as `isError`, not a throw). */
  const call = async (
    args: Record<string, unknown>,
    sessionId: string,
    role: "agent" | "pm" = "agent",
  ) => {
    const out = (await services.tools.call("update_checklist", args, {
      role,
      sessionId,
      projectId: project.id,
      caller: "mcp",
      signal: new AbortController().signal,
    })) as { isError?: boolean; text: string };
    return { error: out.isError === true, text: out.text };
  };

  const listed = (sessionId: string) =>
    services.tools
      .forRole("agent", { projectId: project.id, sessionId })
      .map((t) => t.name)
      .includes("update_checklist");

  /** The done flags of the issue's items on the fake, in order. */
  const doneOnFake = (ref: TrackerRef) =>
    fake.checklists
      .filter((c) => c.issueId === fake.byNumber(ref.number)?.id)
      .flatMap((c) => c.items.map((i) => i.done));

  afterEach(async () => {
    services.automations.stop();
    services.github.stop();
    await env.close();
  });

  it("lists the session issue's items, then ticks the chosen ones on itsaplan", async () => {
    setup();
    const ref = startedIssue(fake, ["works", "tested"]);
    const session = agentSession({ number: ref.number, key: ref.key, url: "https://plan.test/i" });
    expect(listed(session.id)).toBe(true);

    const before = (await call({}, session.id)).text;
    expect(before).toContain(`${ref.key} checklist: 0 of 2 done.`);
    const id = /- \[ \] works \(id (\S+)\)/.exec(before)?.[1];
    if (!id) throw new Error(`no item id in: ${before}`);

    const after = (await call({ items: [{ id }] }, session.id)).text;
    expect(after).toContain("1 of 2 done.");
    expect(after).toContain("- [x] works");
    expect(doneOnFake(ref)).toEqual([true, false]);
  });

  it("refuses an id the issue doesn't have, and ticks nothing", async () => {
    setup();
    const ref = startedIssue(fake, ["works"]);
    const session = agentSession({ number: ref.number, key: ref.key, url: "https://plan.test/i" });
    const out = await call({ number: ref.number, items: [{ id: "999999" }] }, session.id);
    expect(out.error).toBe(true);
    expect(out.text).toContain(`${ref.key} has no checklist item 999999`);
    expect(doneOnFake(ref)).toEqual([false]);
  });

  describe("an agent acts only on its own session's issue (CDEN-169)", () => {
    /** The first item's id on the fake, to tick without asking the tool. */
    const firstItemId = (ref: TrackerRef) => {
      const issueId = fake.byNumber(ref.number)?.id;
      const id = fake.checklists.find((c) => c.issueId === issueId)?.items[0]?.id;
      if (id === undefined) throw new Error(`no item on ${ref.key}`);
      return String(id);
    };

    it("refuses another issue's number, reading and writing nothing on the tracker", async () => {
      setup();
      const own = startedIssue(fake, ["mine"]);
      const other = startedIssue(fake, ["theirs"]);
      const session = agentSession({
        number: own.number,
        key: own.key,
        url: "https://plan.test/i",
      });
      const sent = fake.requests.length;

      const out = await call(
        { number: other.number, items: [{ id: firstItemId(other) }] },
        session.id,
      );
      expect(out.error).toBe(true);
      expect(out.text).toContain(`only your session's issue, ${own.key}`);
      expect(fake.requests.slice(sent)).toEqual([]);
      expect(doneOnFake(other)).toEqual([false]);

      // Listing it is refused the same way.
      expect((await call({ number: other.number }, session.id)).error).toBe(true);
      expect(fake.requests.slice(sent)).toEqual([]);
    });

    it("ticks its own issue when it names its own number", async () => {
      setup();
      const own = startedIssue(fake, ["mine", "also"]);
      startedIssue(fake, ["theirs"]);
      const session = agentSession({
        number: own.number,
        key: own.key,
        url: "https://plan.test/i",
      });
      const out = await call({ number: own.number, items: [{ id: firstItemId(own) }] }, session.id);
      expect(out.error).toBe(false);
      expect(out.text).toContain(`${own.key} checklist: 1 of 2 done.`);
      expect(doneOnFake(own)).toEqual([true, false]);
    });

    it("ticks its own issue when it omits the number", async () => {
      setup();
      const own = startedIssue(fake, ["mine"]);
      const session = agentSession({
        number: own.number,
        key: own.key,
        url: "https://plan.test/i",
      });
      const out = await call({ items: [{ id: firstItemId(own) }] }, session.id);
      expect(out.error).toBe(false);
      expect(doneOnFake(own)).toEqual([true]);
    });

    it("an agent session with no issue gets the no-issue error, number or not", async () => {
      setup();
      const other = startedIssue(fake, ["theirs"]);
      const session = agentSession(null);
      const sent = fake.requests.length;
      for (const args of [{}, { number: other.number, items: [{ id: firstItemId(other) }] }]) {
        const out = await call(args, session.id);
        expect(out.error).toBe(true);
        expect(out.text).toContain("Your session has no issue");
      }
      expect(fake.requests.slice(sent)).toEqual([]);
      expect(doneOnFake(other)).toEqual([false]);
    });

    it("the PM may still tick any issue in its project by number", async () => {
      setup();
      const issue = startedIssue(fake, ["works"]);
      const out = await call(
        { number: issue.number, items: [{ id: firstItemId(issue) }] },
        "pm-session",
        "pm",
      );
      expect(out.error).toBe(false);
      expect(out.text).toContain(`${issue.key} checklist: 1 of 1 done.`);
      expect(doneOnFake(issue)).toEqual([true]);
    });

    it("refuses another issue's real item id on its own issue, and ticks neither (CDEN-166)", async () => {
      setup();
      const own = startedIssue(fake, ["mine", "also"]);
      const other = startedIssue(fake, ["theirs", "too"]);
      const session = agentSession({
        number: own.number,
        key: own.key,
        url: "https://plan.test/i",
      });
      const otherId = firstItemId(other);

      const out = await call({ number: own.number, items: [{ id: otherId }] }, session.id);
      expect(doneOnFake(other)).toEqual([false, false]);
      expect(doneOnFake(own)).toEqual([false, false]);
      expect(out.error).toBe(true);
      expect(out.text).toContain(`${own.key} has no checklist item ${otherId}`);
    });

    it("the PM is refused another issue's real item id too (CDEN-166)", async () => {
      setup();
      const own = startedIssue(fake, ["works"]);
      const other = startedIssue(fake, ["theirs"]);
      const otherId = firstItemId(other);

      const out = await call({ number: own.number, items: [{ id: otherId }] }, "pm-session", "pm");
      expect(doneOnFake(other)).toEqual([false]);
      expect(doneOnFake(own)).toEqual([false]);
      expect(out.error).toBe(true);
      expect(out.text).toContain(`${own.key} has no checklist item ${otherId}`);
    });
  });

  it("is not offered for a project on GitHub Issues (no checklists)", async () => {
    setup(false);
    const session = agentSession(null);
    expect(listed(session.id)).toBe(false);
    expect((await call({ number: 1 }, session.id)).error).toBe(true);
  });
});

describe("the agent's brief (FR-L9)", () => {
  it("tells the agent to tick the items it satisfied before finishing", () => {
    const prompt = codedenSystemPrompt(
      { role: "agent", startedBy: { kind: "user" }, worktreePath: "/w", autonomy: "auto" },
      null,
      true,
    );
    expect(prompt).toContain("`update_checklist`");
    expect(prompt).toMatch(/before you finish[^.]*tick the checklist items/);
  });
});

describe("unticked items at merge take the C05 path (FR-W2)", () => {
  const ts = "2026-12-01T10:00:00.000Z";

  function mergedPr(ref: TrackerRef): GithubPr {
    return {
      id: "p-itsaplan:40",
      projectId: "p-itsaplan",
      number: 40,
      title: "feat: export",
      state: "merged",
      url: "https://github.com/acme/app/pull/40",
      author: "codeden",
      headBranch: "codeden/export",
      baseBranch: "main",
      headSha: "abc",
      checks: { state: "success", total: 0, passed: 0, failed: 0, pending: 0, checks: [] },
      reviewDecision: "none",
      reviews: [],
      mergeable: "unknown",
      linkedIssues: [],
      requestedReviewers: [],
      commits: [{ sha: "abc", message: "Add the export" }],
      closingLines: closingLines(`Fixes ${ref.key}`),
      sessionId: "s1",
      createdAt: ts,
      updatedAt: ts,
      mergedAt: ts,
      closedAt: ts,
    };
  }

  function followUpOver(fake: FakeItsaplan, ref: TrackerRef) {
    const tracker = adapterOver(fake);
    const project = itsaplanProject(fake);
    const inbox = new Map<string, InboxItem>();
    const current: Session = { ...sampleSession, id: "s1", status: "running" };
    const followUp = new PrFollowUp({
      repo: {
        find: () => ({ session: current }),
        update: (_id: string, fn: (s: Session) => Session) => fn(current),
      },
      inbox: {
        dismissRequestsForSession: () => undefined,
        find: (id: string) => inbox.get(id),
        put: (item: InboxItem) => inbox.set(item.id, item),
      },
      issuesOf: () => ({ project, tracker }),
      store: {
        issue: (_p: string, n: number) => (n === ref.number ? { key: ref.key } : undefined),
      },
      log: () => undefined,
    } as never);
    return { tracker, project, inbox, followUp };
  }

  const stateOf = (fake: FakeItsaplan, ref: TrackerRef) => {
    const issue = fake.byNumber(ref.number);
    return fake.project.columns.find((c) => c.id === issue?.columnId)?.stateType;
  };
  const commentsOn = (fake: FakeItsaplan, ref: TrackerRef) =>
    fake.entries
      .filter((e) => e.kind === "comment" && e.issueId === fake.byNumber(ref.number)?.id)
      .map((e) => e.body ?? "");

  it("leaves it started with one comment and one inbox item, then completes once ticked", async () => {
    const fake = new FakeItsaplan();
    const ref = startedIssue(fake, ["works", "tested"]);
    const env = followUpOver(fake, ref);
    const [first] = (await env.tracker.getIssue(env.project, ref)).checklistItems ?? [];
    if (!first) throw new Error("no checklist items");
    // The agent ticked only one of the two criteria.
    await env.tracker.setChecklistItem(env.project, ref, first.id, true);

    await env.followUp.handle("pr.merged", mergedPr(ref));
    await env.followUp.handle("pr.merged", mergedPr(ref));
    expect(stateOf(fake, ref)).toBe("started");
    const said = commentsOn(fake, ref);
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("still has open checklist items");
    const items = [...env.inbox.values()];
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ status: "open", projectId: env.project.id });
    expect(items[0]?.issue?.key).toBe(ref.key);

    // Every criterion ticked: the same merge follow-up completes it.
    for (const item of (await env.tracker.getIssue(env.project, ref)).checklistItems ?? []) {
      await env.tracker.setChecklistItem(env.project, ref, item.id, true);
    }
    await env.followUp.handle("pr.merged", mergedPr(ref));
    expect(stateOf(fake, ref)).toBe("completed");
  });
});
