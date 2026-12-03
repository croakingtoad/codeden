import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactoryLimits, Project } from "@codeden/contracts";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { type Database, openDatabase } from "../src/db/client";
import { type TriageDeps, TriageService } from "../src/services/automations/triage";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { TestTracker } from "../src/services/trackers/testing/test-tracker";

/**
 * CDEN-142: triage judges an issue's author by the trusted authors qualified with the project's
 * tracker (FR-ID4). On an itsaplan project `itsaplan:carol` vouches for carol; a bare `carol` is a
 * GitHub login and does not.
 */

const ts = "2026-12-01T10:00:00.000Z";
const itsaplanProject = (trustedAuthors: string[]) =>
  Project.parse({
    id: "p-triage-trust",
    kind: "github",
    github: {
      owner: "acme",
      repo: "app",
      remoteUrl: "https://github.com/acme/app.git",
      defaultBranch: "main",
    },
    tracker: {
      kind: "itsaplan",
      baseUrl: "https://plan.test",
      projectKey: "TT",
      identity: { itsaplanUserId: "u1", username: "codeden", actsAs: "pm" },
      missingLabels: "create",
    },
    name: "App",
    slug: "app",
    path: "/tmp/app",
    isGitRepo: true,
    defaultBranch: "main",
    defaultProvider: "fake",
    autonomy: null,
    autonomyMode: "assisted",
    factoryLimits: FactoryLimits.parse({ trustedAuthors }),
    timezone: null,
    createdAt: ts,
    updatedAt: ts,
    archivedAt: null,
  });

describe("triage author trust on an itsaplan project (CDEN-142)", () => {
  let dir: string;
  let db: Database;
  let triage: TriageService;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "codeden-triage-trust-"));
    db = openDatabase(join(dir, "codeden.db"));
    // Issue 1 is not synced, so triage asks the tracker who opened it: carol, without write access.
    const deps = {
      db: db.db,
      trackers: new TrackerRegistry([new TestTracker({ login: "codeden" })]),
      github: {
        viewerLogin: async () => "codeden",
        issueAuthor: async () => ({ login: "carol", association: "none" }),
      },
    } as unknown as TriageDeps;
    triage = new TriageService(deps);
  });

  afterAll(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it("trusts an author listed as `itsaplan:carol`", async () => {
    const trust = await triage.issueAuthorTrust(itsaplanProject(["itsaplan:carol"]), 1);
    expect(trust).toEqual({ trusted: true, author: "carol", checked: true });
  });

  it("does not trust an author listed as a bare `carol`, which is a GitHub login", async () => {
    const trust = await triage.issueAuthorTrust(itsaplanProject(["carol"]), 1);
    expect(trust).toEqual({ trusted: false, author: "carol", checked: true });
  });
});
