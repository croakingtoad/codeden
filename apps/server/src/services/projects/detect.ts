import { existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import type { PackageManager, ProjectDetection } from "@codeden/contracts";
import { badRequest } from "../errors";
import type { Exec } from "../exec";

/** Remove credentials embedded in URLs (`https://user:token@host`). */
export function redactUrls(text: string): string {
  return text.replace(/(\w+:\/\/)[^@\s/]+@/g, "$1***@");
}

/** `owner/repo` from a GitHub remote URL (https, ssh or scp-style); null for other hosts. */
export function parseGitHubRemote(url: string): { owner: string; repo: string } | null {
  const trimmed = url.trim();
  const patterns = [
    /^https?:\/\/(?:[^@/]+@)?github\.com\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i,
    /^git@github\.com:([^/\s]+)\/([^/\s]+?)(?:\.git)?$/i,
    /^ssh:\/\/git@github\.com(?::\d+)?\/([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/i,
  ];
  for (const pattern of patterns) {
    const m = pattern.exec(trimmed);
    if (m?.[1] && m[2]) return { owner: m[1], repo: m[2] };
  }
  return null;
}

/**
 * Validate a clone source. Accepts GitHub URLs, `owner/repo` shorthand (expanded to an https
 * GitHub URL) and other git URLs (https, ssh, file). Never anything that git could read as an
 * option.
 */
export function normalizeCloneUrl(input: string): { url: string; name: string } {
  const value = input.trim();
  if (!value || value.startsWith("-") || /\s/.test(value)) {
    throw badRequest("Enter a git URL or owner/repo", "invalid_clone_url");
  }
  if (/^[\w.-]+\/[\w.-]+$/.test(value)) {
    const [owner, repo] = value.split("/") as [string, string];
    const cleanRepo = repo.replace(/\.git$/, "");
    return { url: `https://github.com/${owner}/${cleanRepo}.git`, name: cleanRepo };
  }
  if (!/^(https?:\/\/|ssh:\/\/|git@[\w.-]+:|file:\/\/)/i.test(value)) {
    throw badRequest("Unsupported clone URL", "invalid_clone_url");
  }
  const last = value.replace(/\/+$/, "").split(/[/:]/).at(-1) ?? "";
  const name = last.replace(/\.git$/i, "");
  if (!name) throw badRequest("Cannot work out the repository name", "invalid_clone_url");
  return { url: value, name };
}

/** Package manager from lock files, then `package.json#packageManager`. */
export function detectPackageManager(dir: string): PackageManager | null {
  const locks: Array<[string, PackageManager]> = [
    ["pnpm-lock.yaml", "pnpm"],
    ["bun.lock", "bun"],
    ["bun.lockb", "bun"],
    ["yarn.lock", "yarn"],
    ["package-lock.json", "npm"],
  ];
  for (const [file, pm] of locks) if (existsSync(join(dir, file))) return pm;
  try {
    const pkg = JSON.parse(readFileSync(join(dir, "package.json"), "utf8")) as {
      packageManager?: unknown;
    };
    if (typeof pkg.packageManager === "string") {
      const name = pkg.packageManager.split("@")[0];
      if (name === "pnpm" || name === "npm" || name === "yarn" || name === "bun") return name;
    }
    return "npm";
  } catch {
    return null;
  }
}

/** Worktree setup commands to suggest for a package manager (§14 step 5). */
export function suggestedSetup(pm: PackageManager | null): string[] {
  return pm ? [`${pm} install`] : [];
}

/** True when `path` exists and is a directory. */
export function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/**
 * Whether two paths name the same folder, following symlinks (macOS `/var` → `/private/var`)
 * and ignoring case on Windows.
 */
export function sameRealPath(a: string, b: string): boolean {
  const real = (p: string) => {
    try {
      return realpathSync.native(p);
    } catch {
      return resolve(p);
    }
  };
  const [x, y] = [real(a), real(b)];
  return process.platform === "win32" ? x.toLowerCase() === y.toLowerCase() : x === y;
}

async function git(exec: Exec, cwd: string, args: string[]): Promise<string | null> {
  const result = await exec("git", ["-C", cwd, ...args], { timeoutMs: 10_000 });
  return result.code === 0 ? result.stdout.trim() || null : null;
}

/**
 * `origin`'s default branch: what the remote's own HEAD names (only with `askRemote`), else the
 * local `origin/HEAD` when it still points at a branch that exists. The local copy is set at
 * clone time and a fetch never moves it, so it can name a branch the remote has since replaced
 * or deleted. Null when neither is known (offline with no usable `origin/HEAD`).
 */
async function originDefault(exec: Exec, dir: string, askRemote: boolean): Promise<string | null> {
  if (askRemote) {
    // No prompt can hold it (runTool turns them off) and git()'s 10 s timeout bounds a remote
    // that never answers.
    const remote = await git(exec, dir, ["ls-remote", "--symref", "origin", "HEAD"]);
    const named = remote?.match(/^ref:\s+refs\/heads\/(\S+)\s+HEAD$/m)?.[1];
    if (named) return named;
  }
  const local = await git(exec, dir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (!local) return null;
  const exists = await git(exec, dir, [
    "rev-parse",
    "--verify",
    "--quiet",
    "refs/remotes/origin/HEAD",
  ]);
  return exists ? local.replace(/^origin\//, "") : null;
}

/** A folder's git root (null: none) and package manager, before any remote or branch is read. */
function baseDetection(dir: string, root: string | null): ProjectDetection {
  const packageManager = detectPackageManager(dir);
  return {
    isGitRepo: root !== null,
    gitRoot: root ? resolve(root) : null,
    remoteUrl: null,
    github: null,
    defaultBranch: null,
    currentBranch: null,
    packageManager,
    suggestedSetupCommands: suggestedSetup(packageManager),
  };
}

/**
 * What `detectProject` finds in a folder that git can't find a checkout for, without running
 * git: there is no `.git` (a folder, or a worktree's file) in it or in any folder above it,
 * which is where git looks. Null when there is one: only git can tell what it is. Only a few
 * file checks, so server start runs it for every project before it serves anything (#454).
 */
export function detectPlainFolder(dir: string): ProjectDetection | null {
  for (let at = resolve(dir); ; ) {
    if (existsSync(join(at, ".git"))) return null;
    const parent = dirname(at);
    if (parent === at) return baseDetection(dir, null);
    at = parent;
  }
}

/**
 * Inspect a folder: git checkout, remote, GitHub coordinates, branches, package manager.
 * `askOrigin` also asks the remote for its default branch, a network call: adding a project
 * sets it; the checks that run at server start and after turns, which keep a stored default
 * branch, read only what the clone already has.
 */
export async function detectProject(
  exec: Exec,
  dir: string,
  opts: { askOrigin?: boolean } = {},
): Promise<ProjectDetection> {
  const root = await git(exec, dir, ["rev-parse", "--show-toplevel"]);
  const base = baseDetection(dir, root);
  if (!root) return base;

  const [rawRemote, current] = await Promise.all([
    git(exec, dir, ["remote", "get-url", "origin"]),
    git(exec, dir, ["symbolic-ref", "--short", "HEAD"]),
  ]);
  // A token embedded in the remote URL must never reach the event log or the UI.
  const remoteUrl = rawRemote ? redactUrls(rawRemote) : null;
  const defaultBranch =
    (rawRemote ? await originDefault(exec, dir, opts.askOrigin === true) : null) ?? current;
  const gh = remoteUrl ? parseGitHubRemote(remoteUrl) : null;
  return {
    ...base,
    remoteUrl,
    currentBranch: current,
    defaultBranch,
    github: gh && remoteUrl ? { ...gh, remoteUrl, defaultBranch: defaultBranch ?? "main" } : null,
  };
}
