/**
 * Live itsaplan check of the runner claim (CDEN-61, FR-R1…FR-R3): a real issue is delegated to
 * CodeDen's agent in a real itsaplan, CodeDen's claim loop takes the run, the dispatcher hands it
 * to a session and reports it (heartbeat, events, result), and itsaplan shows the run succeeded.
 * Opt-in, and needs a THROWAWAY project and agent:
 *   ITSAPLAN_LIVE=1 ITSAPLAN_BASE_URL=http://127.0.0.1:3000 \
 *   ITSAPLAN_TOKEN=<CodeDen agent's API key> ITSAPLAN_DELEGATOR_TOKEN=<a member's API key> \
 *   ITSAPLAN_PROJECT=<throwaway project key> \
 *   pnpm exec vitest run apps/server/test/live/itsaplan-runner
 * - `ITSAPLAN_BASE_URL`: the API base (where `GET /me` answers).
 * - `ITSAPLAN_TOKEN`: the key of the agent CodeDen claims for. The agent must react to delegation
 *   and have no invocation URL, and should serve only this project: the test claims its runs, and
 *   a run of another issue it claims on the way is left to be handed out again.
 * - `ITSAPLAN_DELEGATOR_TOKEN`: a member's key, which creates the issue and delegates it (itsaplan
 *   queues no run for an agent that delegates to itself) and reads the run's status at the end.
 * - `ITSAPLAN_LIVE_WAIT_MS` (optional, default 300000): how long to wait for the run to be queued
 *   (the agent's delegation delay).
 * itsaplan is real; CodeDen's side is its real tracker, claim loop and dispatcher over a scratch
 * database. The session the dispatcher starts is recorded, not run: the test writes its row (as
 * the sessions service would) and ends it with a result. The issue is archived afterwards.
 */

import { randomBytes } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultSettings, type Project, type StartSessionRequestInit } from "@codeden/contracts";
import { eq } from "drizzle-orm";
import { afterAll, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../../src/db/client";
import { itsaplanRuns, sessions } from "../../src/db/schema";
import { MemorySecretStore } from "../../src/services/secrets";
import { ItsaplanClient } from "../../src/services/trackers/itsaplan/client";
import { ItsaplanRunDispatch } from "../../src/services/trackers/itsaplan/dispatch";
import { ItsaplanRunner } from "../../src/services/trackers/itsaplan/runner";
import { ItsaplanTracker } from "../../src/services/trackers/itsaplan/tracker";
import { TrackerRegistry } from "../../src/services/trackers/registry";
import { removeTree } from "../support/remove-tree";

const env = process.env;
const LIVE = env.ITSAPLAN_LIVE === "1";
const baseUrl = env.ITSAPLAN_BASE_URL ?? "";
const projectKey = env.ITSAPLAN_PROJECT ?? "";
const waitMs = Number(env.ITSAPLAN_LIVE_WAIT_MS ?? 300_000);

async function withToken(token: string) {
  const secrets = new MemorySecretStore();
  await secrets.set("itsaplan.token", token);
  return {
    client: new ItsaplanClient({ secrets, baseUrl }),
    tracker: new ItsaplanTracker({ secrets, savedBaseUrl: () => baseUrl }),
  };
}

describe.skipIf(!LIVE)("itsaplan runner live (ITSAPLAN_LIVE=1)", () => {
  let dir: string | null = null;
  let database: Database | null = null;
  let archive: (() => Promise<unknown>) | null = null;

  afterAll(async () => {
    await archive?.();
    database?.close();
    if (dir) await removeTree(dir);
  });

  it(
    "claims a delegated issue, reports it, and itsaplan shows the run succeeded",
    async () => {
      const { ITSAPLAN_TOKEN: agentToken, ITSAPLAN_DELEGATOR_TOKEN: delegatorToken } = env;
      if (!baseUrl || !agentToken || !delegatorToken || !projectKey) {
        throw new Error(
          "Set ITSAPLAN_BASE_URL, ITSAPLAN_TOKEN, ITSAPLAN_DELEGATOR_TOKEN and ITSAPLAN_PROJECT",
        );
      }
      const agent = await withToken(agentToken);
      const delegator = await withToken(delegatorToken);
      const me = await agent.client.get<{ user: { id: string; username: string } }>("/me");
      const project = {
        id: "p-live",
        name: "itsaplan runner live",
        archivedAt: null,
        autonomyMode: "manual",
        tracker: {
          kind: "itsaplan",
          baseUrl,
          projectKey,
          identity: { itsaplanUserId: me.user.id, username: me.user.username, actsAs: "pm" },
          missingLabels: "skip",
        },
      } as Project;

      dir = mkdtempSync(join(tmpdir(), "codeden-itsaplan-runner-live-"));
      const db = openDatabase(join(dir, "codeden.db"));
      database = db;
      const runner = new ItsaplanRunner({
        db: db.db,
        projects: () => [project],
        claim: (p) => agent.tracker.claimRun(p),
        trackers: new TrackerRegistry([agent.tracker]),
        enabled: () => true,
      });
      const starts: StartSessionRequestInit[] = [];
      const dispatch = new ItsaplanRunDispatch({
        db: db.db,
        projects: () => [project],
        settings: () => defaultSettings(),
        tracker: () => agent.tracker,
        sessions: {
          start: async (req) => {
            starts.push(req);
            return {};
          },
        },
        factory: { queueIssue: async () => ({}) },
        statusMoves: {
          move: async (p, ref, status, opts) =>
            (await agent.tracker.setStatus(p, ref, status, opts)) ? "moved" : "unchanged",
        },
        sendToRole: async () => {
          throw new Error("a delegated leaf goes to a session, not to an actor");
        },
      });

      // A member creates an issue and delegates it to CodeDen's agent: itsaplan queues a run.
      const title = `codeden runner live ${randomBytes(4).toString("hex")}`;
      const issue = await delegator.tracker.createIssue(project, {
        title,
        body: "Live runner test",
        labels: [],
      });
      const issueId = Number(issue.externalId);
      archive = () =>
        delegator.client.post(`/projects/${encodeURIComponent(projectKey)}/issues/bulk/archive`, {
          ids: [issueId],
        });
      await delegator.client.patch(`/issues/${issueId}`, { delegateUserId: me.user.id });

      // CodeDen's claim loop takes it (after the agent's delegation delay).
      const ours = () =>
        db.db.select().from(itsaplanRuns).where(eq(itsaplanRuns.issueIdentifier, issue.key)).get();
      const deadline = Date.now() + waitMs;
      while (!ours() && Date.now() < deadline) {
        await runner.claimFor(project);
        if (!ours()) await new Promise((r) => setTimeout(r, 5_000));
      }
      const claimed = ours();
      if (!claimed) throw new Error(`No run for ${issue.key} was claimed in ${waitMs} ms`);
      expect(claimed).toMatchObject({ trigger: "delegation", status: "pending" });

      // Dispatched: a session is started on the issue, which moves to started.
      await dispatch.tick();
      expect(starts.map((s) => s.issue?.key)).toEqual([issue.key]);
      expect(ours()?.status).toBe("dispatched");

      // The session works: a heartbeat keeps the run leased and its start is an event.
      const now = () => new Date().toISOString();
      const row = {
        id: "s-live",
        projectId: project.id,
        role: "agent",
        startedBy: { kind: "user" } as never,
        purpose: issue.key,
        workKey: `issue:${issue.key}`,
        scope: {} as never,
        provider: "fake",
        autonomy: "auto",
        status: "running",
        cwd: dir,
        issue: {
          number: issue.number,
          url: issue.url,
          key: issue.key,
          tracker: "itsaplan" as const,
        },
        createdAt: now(),
        updatedAt: now(),
      };
      db.db.insert(sessions).values(row).run();
      await dispatch.tick();
      expect(ours()?.status).toBe("dispatched");
      expect(ours()?.failures).toBe(0);
      if (claimed.traceEvents) expect(ours()?.eventOffset).toBeGreaterThan(0);

      // The session ends with a result: the run is finished in itsaplan.
      db.db
        .update(sessions)
        .set({
          status: "idle",
          result: { outcome: "success", summary: "Live runner test done.", at: now() },
          updatedAt: now(),
        })
        .where(eq(sessions.id, row.id))
        .run();
      await dispatch.tick();
      expect(ours()).toMatchObject({ status: "finished", failures: 0 });

      const run = await delegator.client.get<{ status: string; output: string | null }>(
        `/agent-runs/${claimed.runId}`,
      );
      expect(run).toMatchObject({ status: "success" });
      expect(run.output).toContain("Live runner test done.");
    },
    waitMs + 120_000,
  );
});
