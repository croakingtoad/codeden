import { copyFileSync, mkdirSync, mkdtempSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FactoryLimits, type GithubPr, Project } from "@codeden/contracts";
import { eq } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { findMigrationsDir, openDatabase } from "../src/db/client";
import { githubPrs } from "../src/db/schema";
import { GithubFactoryCodeHost } from "../src/services/factory/github-port";
import { TrackerFactoryIssues } from "../src/services/factory/issues-port";
import type { GithubService } from "../src/services/github/github-service";
import { closingLines } from "../src/services/github/graphql";
import { prToRow, rowToPr } from "../src/services/github/rows";
import { parseClosingRefs } from "../src/services/trackers/itsaplan/write";
import { TrackerRegistry } from "../src/services/trackers/registry";
import { TestTracker } from "../src/services/trackers/testing/test-tracker";
import { removeTree } from "./support/remove-tree";

/**
 * CDEN-106: the PR projection keeps the body's closing-keyword lines, so a tracker without native
 * PR linking (itsaplan) sees "Fixes CDEN-12" written only in the PR body, and the factory settles
 * the failed item as merged, resolved by that PR.
 */

const ts = "2026-12-01T10:00:00.000Z";
const project = Project.parse({
  id: "p-tt",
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
  factoryLimits: FactoryLimits.parse({}),
  timezone: null,
  createdAt: ts,
  updatedAt: ts,
  archivedAt: null,
});

const basePr: GithubPr = {
  id: `${project.id}:40`,
  projectId: project.id,
  number: 40,
  title: "Export to CSV",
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
  commits: [{ sha: "abc", message: "Add the export" }],
  sessionId: null,
  createdAt: ts,
  updatedAt: ts,
  mergedAt: ts,
  closedAt: ts,
};

/** The itsaplan tracker's own closing-keyword parsing (Fixes/Closes/Resolves only). */
function itsaplanLike(nativePrLinking = false): TestTracker {
  const tracker = new TestTracker({ capabilities: { nativePrLinking } });
  tracker.parseClosingRefs = (text) => parseClosingRefs(text);
  return tracker;
}

/** Whether the factory sees PR #40 (as projected) closing TT-1, through the real code-host port. */
function resolvedBy(pr: GithubPr, tracker = itsaplanLike()): number | null {
  const host = new GithubFactoryCodeHost({
    data: { prs: () => [pr] },
  } as unknown as GithubService);
  const issues = new TrackerFactoryIssues({
    trackers: new TrackerRegistry([tracker]),
    projects: { get: () => project },
    github: {} as GithubService,
  });
  const issue = tracker.capabilities.nativePrLinking
    ? { number: 1, key: "#1" }
    : { number: 1, key: "TT-1" };
  return (
    host.mergedPrs(project.id).find((p) => issues.closes(project.id, issue, p))?.ref.number ?? null
  );
}

describe("PR body closing lines (CDEN-106)", () => {
  it("keeps only the body lines with a closing keyword, whatever the reference looks like", () => {
    const body = [
      "Adds the CSV export.",
      "",
      "Fixes TT-1",
      "  closes: #7  ",
      "Refs TT-2",
      "Part of TT-3",
      "This fixes nothing in particular",
      "A fix:",
    ].join("\r\n");
    expect(closingLines(body)).toEqual([
      "Fixes TT-1",
      "closes: #7",
      "This fixes nothing in particular",
    ]);
    expect(closingLines("")).toEqual([]);
  });

  it("settles a PR whose body alone says Fixes TT-1 as resolving TT-1", () => {
    const pr = { ...basePr, closingLines: closingLines("Adds the export.\n\nFixes TT-1\n") };
    expect(resolvedBy(pr)).toBe(40);
  });

  it("does not settle on Refs or Part of in the body", () => {
    expect(resolvedBy({ ...basePr, closingLines: closingLines("Refs TT-1\nPart of TT-1") })).toBe(
      null,
    );
    expect(resolvedBy({ ...basePr, closingLines: closingLines("Fixes TT-12") })).toBe(null);
  });

  it("reads title and commits for a PR synced before the body lines were kept", () => {
    expect(resolvedBy(basePr)).toBe(null);
    expect(resolvedBy({ ...basePr, commits: [{ sha: "abc", message: "Fixes TT-1" }] })).toBe(40);
  });

  it("leaves a natively linked tracker (GitHub) on GitHub's own links", () => {
    const github = itsaplanLike(true);
    expect(resolvedBy({ ...basePr, closingLines: ["Fixes #1"] }, github)).toBe(null);
    expect(resolvedBy({ ...basePr, linkedIssues: [1], closingLines: [] }, github)).toBe(40);
  });
});

describe("closing_lines migration on an existing database (CDEN-106)", () => {
  let home: string | null = null;
  afterEach(() => {
    if (home) removeTree(home);
    home = null;
  });

  it("adds the column as null to existing rows, and the next sync fills it", () => {
    home = mkdtempSync(join(tmpdir(), "codeden-closing-lines-"));
    const all = findMigrationsDir();
    const before = join(home, "migrations-before");
    for (const name of readdirSync(all).filter((n) => !n.endsWith("_github_pr_closing_lines"))) {
      if (name === "meta") continue;
      mkdirSync(join(before, name), { recursive: true });
      copyFileSync(join(all, name, "migration.sql"), join(before, name, "migration.sql"));
    }
    const file = join(home, "codeden.db");

    const old = openDatabase(file, before);
    const cols = old.client.prepare("PRAGMA table_info(github_prs)").all() as Array<{
      name: string;
    }>;
    expect(cols.map((c) => c.name)).not.toContain("closing_lines");
    old.client
      .prepare(
        `INSERT INTO github_prs (project_id, number, title, state, url, head_branch, base_branch,
          linked_issues, commits, updated_at, synced_at)
         VALUES (?, 40, 'Export to CSV', 'merged', ?, 'codeden/export', 'main', '[]',
          '[{"sha":"abc","message":"Add the export"}]', ?, ?)`,
      )
      .run(project.id, basePr.url, ts, ts);
    old.close();

    const db = openDatabase(file);
    try {
      const read = () => {
        const row = db.db.select().from(githubPrs).where(eq(githubPrs.number, 40)).get();
        if (!row) throw new Error("row missing");
        return rowToPr(row);
      };
      const migrated = read();
      expect(migrated.closingLines).toBeUndefined();
      expect(resolvedBy(migrated)).toBe(null);

      const synced = { ...migrated, closingLines: closingLines("Fixes TT-1") };
      db.db.update(githubPrs).set(prToRow(synced, ts)).where(eq(githubPrs.number, 40)).run();
      expect(read().closingLines).toEqual(["Fixes TT-1"]);
      expect(resolvedBy(read())).toBe(40);
    } finally {
      db.close();
    }
  });
});
