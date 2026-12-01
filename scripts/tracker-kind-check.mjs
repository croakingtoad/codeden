// FR-S10: issue behaviour never branches on `kind === "github"` outside the GitHub tracker
// adapter. It reads the tracker registry (`TrackerRegistry.forProject`), the tracker's
// capabilities, or the project's tracker config (`hasIssueTracker`, `trackerOnCodeHost`).
// The checks that remain ask about the code host: the project's GitHub repository, its PRs,
// remote, Docker clones and the factory's GitHub gating. Each one is listed below with why it
// stays; a new site fails the check until it is moved behind the seam or listed here.
//
// `node scripts/tracker-kind-check.mjs` prints every site and exits 1 when one is not listed
// (or a listed file has fewer sites than recorded). `tracker-kind-check.test.mjs` runs it in
// `pnpm test`.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Where product code lives; tests, fixtures and generated files are not scanned. */
const SCANNED = ["apps/server/src", "apps/web/src", "apps/cli/src", "apps/runner/src", "packages"];

/** The GitHub tracker adapter: the one place issue behaviour may know it is on GitHub. */
const ADAPTER = "apps/server/src/services/trackers/github/";

/** `kind === "github"`, `kind !== 'github'`, `"github" === x.kind`, with or without `?.`. */
const KIND_CHECK = /\bkind\s*[!=]==?\s*["']github["']|["']github["']\s*[!=]==?\s*[\w.?]*\bkind\b/;

/**
 * The code-host checks that stay, per file: how many sites and why. A project's `kind` is
 * `github` exactly when it has a GitHub repository (`project.github`), so these ask "is there a
 * GitHub repo / PR flow / remote", never "where do the issues come from".
 */
export const CODE_HOST_SITES = {
  // Contracts
  "packages/contracts/src/automations-api.ts": [
    1,
    "templateNeeds: requiresCodeHost needs a GitHub project",
  ],
  "packages/contracts/src/entities/project.ts": [
    1,
    "trackerOnCodeHost: GitHub Issues lives in the GitHub repository",
  ],
  // Server: repository, PRs, remotes, Docker, persistence
  "apps/server/src/db/rows.ts": [3, "persists the project's GitHub repository columns"],
  "apps/server/src/execution/sandboxes.ts": [2, "Docker sandboxes clone from GitHub"],
  "apps/server/src/mcp/prompt.ts": [1, "create_pull_request guidance needs the PR flow"],
  "apps/server/src/mcp/tools/github/available.ts": [
    1,
    "PR and evidence tools need a GitHub repository",
  ],
  "apps/server/src/mcp/tools/orchestrator/projects.ts": [
    1,
    "shows the project's GitHub repository",
  ],
  "apps/server/src/services/factory/context.ts": [
    1,
    "factory PRs target the repository's default branch",
  ],
  "apps/server/src/services/factory/factory-service.ts": [
    1,
    "the vision is shared through a GitHub PR",
  ],
  "apps/server/src/services/factory/scout.ts": [1, "the repository's default branch"],
  "apps/server/src/services/git-broker.ts": [1, "push credentials for the GitHub remote"],
  "apps/server/src/services/github/github-service.ts": [
    2,
    "PR list and githubRepo(): the code host",
  ],
  "apps/server/src/services/github/projection.ts": [
    1,
    "a changed GitHub repository resets the PR projection",
  ],
  "apps/server/src/services/github/sync.ts": [
    3,
    "PR polling runs for projects with a GitHub repository",
  ],
  "apps/server/src/services/projects/project-service.ts": [
    3,
    "Docker backend, remote check and disconnecting GitHub",
  ],
  "apps/server/src/services/projects/reconcile.ts": [1, "GitHub remote re-detection"],
  "apps/server/src/services/sessions/launcher.ts": [1, "fetch the GitHub remote before a worktree"],
  "apps/server/src/services/sessions/setup-gate.ts": [
    1,
    "links the PR that changed setup commands",
  ],
  "apps/server/src/services/trackers/source.ts": [
    2,
    "the GitHub repository is part of a project's reset key",
  ],
  // Web: repository, PRs, remotes, factory gating (FR-A3 moves that to the code host + any tracker)
  "apps/web/src/components/factory/autonomy-dialog.tsx": [3, "factory modes need a GitHub project"],
  "apps/web/src/components/github/project-github.tsx": [
    1,
    "the GitHub tab needs a GitHub repository (PRs)",
  ],
  "apps/web/src/components/github/remote-check.tsx": [1, "GitHub remote warning"],
  "apps/web/src/components/settings/sections-github.tsx": [
    2,
    "lists each project's GitHub repository",
  ],
  "apps/web/src/components/thread/session-github-badges.tsx": [1, "polls the session's PR status"],
  "apps/web/src/components/workbench/open-pr.ts": [1, "the open-a-PR offer needs the PR flow"],
  "apps/web/src/lib/api/mock/projects.ts": [
    4,
    "mock client: Docker backend and GitHub remote checks",
  ],
  "apps/web/src/lib/pull-request.ts": [1, "pull requests need a GitHub repository"],
  "apps/web/src/routes/project.tsx": [1, "shows the project's GitHub repository"],
};

function* sourceFiles(dir) {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (["node_modules", "dist", "test", "e2e", "drizzle"].includes(entry.name)) continue;
    const path = join(dir, entry.name);
    if (entry.isDirectory()) yield* sourceFiles(path);
    else if (/\.(ts|tsx|mts|mjs)$/.test(entry.name) && !/\.test\.\w+$/.test(entry.name)) {
      yield path;
    }
  }
}

/** Every `kind === "github"` site in product code outside the adapter: `{ file, line, text }`. */
export function kindChecks(root = ROOT) {
  const sites = [];
  for (const dir of SCANNED) {
    for (const path of sourceFiles(join(root, dir))) {
      const file = relative(root, path).split(sep).join("/");
      if (file.startsWith(ADAPTER)) continue;
      readFileSync(path, "utf8")
        .split(/\r?\n/)
        .forEach((text, i) => {
          if (KIND_CHECK.test(text)) sites.push({ file, line: i + 1, text: text.trim() });
        });
    }
  }
  return sites;
}

/**
 * Sites not covered by `CODE_HOST_SITES` (issue behaviour that must go behind the seam), and
 * listed files whose count no longer matches (update the list when a code-host check goes).
 */
export function unlistedChecks(sites, listed = CODE_HOST_SITES) {
  const byFile = new Map();
  for (const site of sites) byFile.set(site.file, [...(byFile.get(site.file) ?? []), site]);
  const unlisted = [];
  const stale = [];
  for (const [file, found] of byFile) {
    const allowed = listed[file]?.[0] ?? 0;
    if (found.length > allowed) unlisted.push(...found);
    else if (found.length < allowed) stale.push(file);
  }
  for (const file of Object.keys(listed)) if (!byFile.has(file)) stale.push(file);
  return { unlisted, stale };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const sites = kindChecks();
  const { unlisted, stale } = unlistedChecks(sites);
  console.log(`Issue-behaviour kind === "github" sites outside the adapter: ${unlisted.length}`);
  for (const s of unlisted) console.log(`  ${s.file}:${s.line}  ${s.text}`);
  console.log(`\nCode-host checks that stay: ${sites.length - unlisted.length}`);
  for (const s of sites) {
    if (unlisted.includes(s)) continue;
    console.log(`  ${s.file}:${s.line}  (${CODE_HOST_SITES[s.file]?.[1]})  ${s.text}`);
  }
  if (stale.length > 0)
    console.log(`\nListed with fewer sites now (update the list): ${stale.join(", ")}`);
  process.exitCode = unlisted.length > 0 || stale.length > 0 ? 1 : 0;
}
