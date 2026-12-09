// FR-S10: issue behaviour never branches on `kind === "github"` outside the GitHub tracker
// adapter. It reads the tracker registry (`TrackerRegistry.forProject`), the tracker's
// capabilities, or the project's tracker config (`hasIssueTracker`, `trackerOnCodeHost`).
// The checks that remain ask about the code host: the project's GitHub repository, its PRs,
// remote, Docker clones and the factory's GitHub gating. Each one is listed below, by its line,
// with why it stays; a new site fails the check until it is moved behind the seam or listed here.
//
// A site is a comparison of a kind with "github" or with a constant holding "github"
// (`x.kind === "github"`, `kind !== GITHUB`, `"github" === project.tracker?.kind`), or a
// `case "github":` in a `switch` on a kind. A kind is `kind`, any name ending in `Kind`
// (`trackerKind`) or `x["kind"]`; "github" may be quoted with ' " or `. A constant is a
// `const` holding "github" (or an array holding it, or an object member `KINDS.GITHUB`), or
// one imported under an alias. `Object.is(kind, "github")` (either order) and
// `["github", ...].includes(kind)` / `GITHUB_KINDS.includes(kind)` count as comparisons.
//
// Still not seen (the check is line based, not an AST): a `switch (` whose head is split over
// lines, a helper that takes the kind (`isGh(t.kind)`), and a lookup map keyed by kind
// (`{ github: a, local: b }[t.kind]`).
//
// `node scripts/tracker-kind-check.mjs` prints every site and exits 1 when one is not listed
// (or a listed line is gone). `tracker-kind-check.test.mjs` runs it in `pnpm test`.

// biome-ignore-all lint/suspicious/noTemplateCurlyInString: allowed sites are source lines, quoted as text.

import { readdirSync, readFileSync } from "node:fs";
import { join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Where product code lives; tests, fixtures and generated files are not scanned. */
const SCANNED = ["apps/server/src", "apps/web/src", "apps/cli/src", "apps/runner/src", "packages"];

/** The GitHub tracker adapter: the one place issue behaviour may know it is on GitHub. */
const ADAPTER = "apps/server/src/services/trackers/github/";

const GITHUB = "[\"'`]github[\"'`]";
const DECLARE = "\\b(?:const|let|var)\\s+([A-Za-z_$][\\w$]*)\\s*(?::[^=]+)?=\\s*";
/**
 * `const GITHUB_KIND = "github"` (optionally typed or `as const`) or an array holding "github"
 * (`const PR_KINDS = ["github", "gitlab"]`): its name.
 */
const GITHUB_CONST = new RegExp(`${DECLARE}(?:${GITHUB}|\\[[^\\]]*${GITHUB})`, "g");
/** `const KINDS = { GITHUB: "github", ... }`: the name and the object's body. */
const OBJECT_CONST = new RegExp(`${DECLARE}\\{([^}]*)\\}`, "g");
/** A member of an object body whose value is "github": its key. */
const GITHUB_MEMBER = new RegExp(
  `(?:^|[{,\\s])["']?([A-Za-z_$][\\w$]*)["']?\\s*:\\s*${GITHUB}`,
  "g",
);
/** A kind: `kind`, a name ending in `Kind` (`trackerKind`), or bracket access `x["kind"]`. */
const KIND = "(?:\\bkind\\b|\\b[A-Za-z_$][\\w$]*Kind\\b|\\[\\s*[\"'`]kind[\"'`]\\s*\\])";

/**
 * The code-host checks that stay, per file: each site's trimmed line and why it stays. A
 * project's `kind` is `github` exactly when it has a GitHub repository (`project.github`), so
 * these ask "is there a GitHub repo / PR flow / remote", never "where do the issues come from".
 * A line that occurs twice in a file is listed twice.
 */
export const CODE_HOST_SITES = {
  // Contracts
  "packages/contracts/src/automations-api.ts": [
    [
      'if (template.requiresCodeHost && project.kind !== "github") return "code_host";',
      "templateNeeds: requiresCodeHost needs a GitHub project",
    ],
  ],
  "packages/contracts/src/entities/project.ts": [
    [
      'return tracker?.kind === "github";',
      "trackerOnCodeHost: GitHub Issues lives in the GitHub repository",
    ],
  ],
  // Server: repository, PRs, remotes, Docker, persistence
  "apps/server/src/db/rows.ts": [
    ['github: p.kind === "github" ? p.github : null,', "persists the GitHub repository columns"],
    [
      'return r.kind === "github" ? { kind: "github" } : null;',
      "default tracker for a row written before the tracker column: GitHub Issues on a GitHub project",
    ],
    ['...(r.kind === "github" ? { github } : {}),', "reads the GitHub repository columns"],
  ],
  "apps/server/src/execution/sandboxes.ts": [
    [
      'if (status.available && project && project.kind !== "github") {',
      "Docker sandboxes clone from GitHub",
    ],
    [
      'if (project.kind !== "github") throw new ServiceError(400, "backend_unavailable", NOT_GITHUB);',
      "Docker sandboxes clone from GitHub",
    ],
  ],
  "apps/server/src/mcp/prompt.ts": [
    [
      'if (project?.kind !== "github") return lines;',
      "create_pull_request guidance needs the PR flow",
    ],
  ],
  "apps/server/src/mcp/tools/github/available.ts": [
    [
      'return services.projects.get(caller.projectId).kind === "github";',
      "PR and evidence tools need a GitHub repository",
    ],
  ],
  "apps/server/src/mcp/tools/orchestrator/projects.ts": [
    [
      'github: p.kind === "github" ? `${p.github.owner}/${p.github.repo}` : null,',
      "shows the project's GitHub repository",
    ],
  ],
  "apps/server/src/services/factory/context.ts": [
    ['return project.kind === "github"', "factory PRs target the repository's default branch"],
  ],
  "apps/server/src/services/factory/factory-service.ts": [
    [
      'if (project.kind !== "github" || !this.ctx.codeHost.isGithubProject(projectId)) return saved;',
      "the vision is shared through a GitHub PR",
    ],
  ],
  "apps/server/src/services/factory/scout.ts": [
    ['return project.kind === "github"', "the repository's default branch"],
  ],
  "apps/server/src/services/git-broker.ts": [
    ['if (project.kind === "github") {', "push credentials for the GitHub remote"],
  ],
  "apps/server/src/services/github/github-service.ts": [
    [
      'if (project.kind !== "github") return { connection: localConnection(), sync: null, prs: [] };',
      "PR list: the code host",
    ],
    ['if (project.kind !== "github") {', "githubRepo(): the code host"],
  ],
  "apps/server/src/services/github/projection.ts": [
    [
      'if (!before || next.kind !== "github") return false;',
      "a changed GitHub repository resets the PR projection",
    ],
  ],
  "apps/server/src/services/github/sync.ts": [
    [
      'if (project?.kind !== "github") return Promise.resolve();',
      "PR polling runs for projects with a GitHub repository",
    ],
    [
      'return project.kind === "github" && this.sharesListing(project);',
      "PR polling runs for projects with a GitHub repository",
    ],
    [
      'return this.deps.projects().filter((p) => p.kind === "github" && p.archivedAt === null);',
      "PR polling runs for projects with a GitHub repository",
    ],
  ],
  "apps/server/src/services/projects/project-service.ts": [
    [
      'if (patch.execution.backend === "docker" && current.kind !== "github") {',
      "the Docker backend needs a GitHub repository",
    ],
    ['if (project.kind !== "github") {', "remote check"],
    ['if (current.kind !== "github") return { project: current };', "disconnecting GitHub"],
  ],
  "apps/server/src/services/projects/reconcile.ts": [
    ['if (project.kind === "github") {', "GitHub remote re-detection"],
  ],
  "apps/server/src/services/sessions/launcher.ts": [
    [
      'req.fetch ?? (project.kind === "github" && req.mode === "worktree" && !req.baseRef);',
      "fetch the GitHub remote before a worktree",
    ],
  ],
  "apps/server/src/services/sessions/setup-gate.ts": [
    [
      'const github = project.kind === "github" ? project.github : null;',
      "links the PR that changed setup commands",
    ],
  ],
  "apps/server/src/services/trackers/project-tracker.ts": [
    [
      'if (current.kind !== "github") {',
      "GitHub Issues lives in the GitHub repository: refused for a project with no GitHub remote",
    ],
  ],
  "apps/server/src/services/trackers/source.ts": [
    [
      'case "github":',
      "reset key: each tracker kind names its own issue origin (exhaustive switch over every kind)",
    ],
    [
      'return trackerSourceKey(project.tracker, project.kind === "github" ? project.github : null);',
      "the GitHub repository is part of a project's reset key",
    ],
    [
      'const repo = project.kind === "github" ? `${project.github.owner}/${project.github.repo}` : "";',
      "the GitHub repository is part of a project's reset key",
    ],
  ],
  // Web: repository, PRs, remotes. Factory gating reads the factory status's `needs` (FR-A3).
  "apps/web/src/components/factory/autonomy-dialog.tsx": [
    [
      'const repo = project.kind === "github" ? project.github : null;',
      "shows the GitHub repository (owner/repo) beside the factory's code-host requirement",
    ],
  ],
  "apps/web/src/components/github/project-pulls.tsx": [
    [
      'const github = project.kind === "github";',
      "the Pull requests tab needs a GitHub repository (PRs)",
    ],
  ],
  "apps/web/src/components/github/remote-check.tsx": [
    [
      'if (project.kind !== "github" || !project.remoteWarning) return null;',
      "GitHub remote warning",
    ],
  ],
  "apps/web/src/components/settings/sections-github.tsx": [
    [
      'help={p.kind === "github" ? `${p.github.owner}/${p.github.repo}` : "No GitHub remote"}',
      "lists each project's GitHub repository",
    ],
    [
      '{p.kind === "github" ? "Issue and PR flow" : "Local only"}',
      "lists each project's GitHub repository",
    ],
  ],
  "apps/web/src/components/thread/session-github-badges.tsx": [
    [
      '(project?.kind === "github" || (project ? hasIssueTracker(project) : false)) &&',
      "polls the session's PR status (any tracker also reads its issue's place)",
    ],
  ],
  "apps/web/src/components/workbench/open-pr.ts": [
    [
      'enabled: project?.kind === "github" && session?.role === "agent",',
      "the open-a-PR offer needs the PR flow",
    ],
  ],
  "apps/web/src/lib/api/mock/projects.ts": [
    [
      'project && project.kind !== "github"',
      "mock client: Docker backend needs a GitHub repository",
    ],
    [
      'if (patch.execution?.backend === "docker" && find(id).kind !== "github") {',
      "mock client: Docker backend needs a GitHub repository",
    ],
    ['project.kind === "github"', "mock client: GitHub remote check"],
    ['if (current.kind !== "github") {', "mock client: disconnecting GitHub"],
  ],
  "apps/web/src/lib/pull-request.ts": [
    [
      'if (!session || project?.kind !== "github") return false;',
      "pull requests need a GitHub repository",
    ],
  ],
  "apps/web/src/routes/project.tsx": [
    ['{project.kind === "github" ? (', "shows the project's GitHub repository"],
  ],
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

/**
 * Names of constants declared with the value "github" in `text`: plain and array constants by
 * name, object members as `NAME.KEY`.
 */
export function githubConstants(text) {
  const names = [...text.matchAll(GITHUB_CONST)].map((m) => m[1]);
  for (const [, name, body] of text.matchAll(OBJECT_CONST)) {
    for (const m of body.matchAll(GITHUB_MEMBER)) names.push(`${name}.${m[1]}`);
  }
  return names;
}

/**
 * Local names `text` imports one of `consts` under (CDEN-310): `import { GITHUB_KIND as G }`
 * gives `G`, `import { KINDS as K }` gives `K.GITHUB` for the const `KINDS.GITHUB`, and
 * `import * as ns` (or `import type * as ns`) gives `ns.GITHUB_KIND` and `ns.KINDS.GITHUB`.
 */
function importAliases(text, consts) {
  const aliases = [];
  for (const [, specifiers] of text.matchAll(/\bimport\s*(?:type\s+)?\{([^}]*)\}/g)) {
    for (const [, name, alias] of specifiers.matchAll(
      /([A-Za-z_$][\w$]*)\s+as\s+([A-Za-z_$][\w$]*)/g,
    )) {
      if (consts.includes(name)) aliases.push(alias);
      for (const c of consts) {
        if (c.startsWith(`${name}.`)) aliases.push(`${alias}${c.slice(name.length)}`);
      }
    }
  }
  for (const [, ns] of text.matchAll(
    /\bimport\s+(?:type\s+)?\*\s*as\s+([A-Za-z_$][\w$]*)\s+from\b/g,
  )) {
    for (const c of consts) aliases.push(`${ns}.${c}`);
  }
  return aliases;
}

const escapeName = (name) => name.replace(/[$.]/g, "\\$&");

/**
 * The kind checks in one file's `text`: comparisons of a kind with "github" or one of `consts`
 * (names holding "github"), and `case` labels for those values in a `switch` on a kind.
 */
export function siteLines(text, consts = []) {
  const names = [...consts, ...importAliases(text, consts)];
  const named = names.map((c) => `\\b${escapeName(c)}\\b`);
  const value = [GITHUB, ...named].join("|");
  const list = [`\\[[^\\]]*(?:${value})[^\\]]*\\]`, ...named].join("|");
  const kindRef = `[\\w.?$]*${KIND}`;
  const compare = new RegExp(
    [
      `${KIND}\\s*[!=]==?\\s*(?:${value})`,
      `(?:${value})\\s*[!=]==?\\s*${kindRef}`,
      `\\bObject\\.is\\(\\s*(?:${kindRef}\\s*,\\s*(?:${value})|(?:${value})\\s*,\\s*${kindRef})\\s*\\)`,
      `(?:${list})\\s*\\.includes\\(\\s*${kindRef}\\s*\\)`,
    ].join("|"),
  );
  const caseLabel = new RegExp(`^\\s*case\\s+(?:${value})\\s*:`);
  const switchKind = new RegExp(`${KIND}\\s*$`);
  const lines = text.split(/\r?\n/);
  let switchOnKind = false;
  const found = [];
  lines.forEach((line, i) => {
    const sw = /\bswitch\s*\(([^)]*)\)/.exec(line);
    if (sw) switchOnKind = switchKind.test(sw[1]);
    if (compare.test(line) || (switchOnKind && caseLabel.test(line))) found.push(i);
  });
  return found.map((i) => ({ line: i + 1, text: lines[i].trim() }));
}

/** Every kind check in product code outside the adapter: `{ file, line, text }`. */
export function kindChecks(root = ROOT) {
  const files = [];
  for (const dir of SCANNED) {
    for (const path of sourceFiles(join(root, dir))) {
      files.push({
        file: relative(root, path).split(sep).join("/"),
        text: readFileSync(path, "utf8"),
      });
    }
  }
  const consts = [...new Set(files.flatMap((f) => githubConstants(f.text)))];
  return files
    .filter((f) => !f.file.startsWith(ADAPTER))
    .flatMap((f) => siteLines(f.text, consts).map((s) => ({ file: f.file, ...s })));
}

/**
 * Sites not covered by a listed line in `CODE_HOST_SITES` (issue behaviour that must go behind
 * the seam), and listed lines no site matches any more (update the list when one goes).
 */
export function unlistedChecks(sites, listed = CODE_HOST_SITES) {
  const left = Object.entries(listed).flatMap(([file, entries]) =>
    entries.map(([text, reason]) => ({ file, text, reason })),
  );
  const unlisted = [];
  for (const site of sites) {
    const i = left.findIndex((e) => e.file === site.file && e.text === site.text);
    if (i === -1) unlisted.push(site);
    else site.reason = left.splice(i, 1)[0].reason;
  }
  return { unlisted, stale: left.map((e) => `${e.file}: ${e.text}`) };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const sites = kindChecks();
  const { unlisted, stale } = unlistedChecks(sites);
  console.log(`Issue-behaviour kind === "github" sites outside the adapter: ${unlisted.length}`);
  for (const s of unlisted) console.log(`  ${s.file}:${s.line}  ${s.text}`);
  console.log(`\nCode-host checks that stay: ${sites.length - unlisted.length}`);
  for (const s of sites) {
    if (!unlisted.includes(s)) console.log(`  ${s.file}:${s.line}  (${s.reason})  ${s.text}`);
  }
  if (stale.length > 0) {
    console.log("\nListed lines no longer found (update the list):");
    for (const s of stale) console.log(`  ${s}`);
  }
  process.exitCode = unlisted.length > 0 || stale.length > 0 ? 1 : 0;
}
