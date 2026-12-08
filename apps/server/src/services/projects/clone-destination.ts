import { readdirSync } from "node:fs";
import { conflict } from "../errors";
import type { Exec } from "../exec";
import { parseGitHubRemote, redactUrls, sameRealPath } from "./detect";

/**
 * A comparable form of a git URL: `github.com/owner/repo` in lower case for any GitHub form
 * (https, ssh, scp-style, with or without `.git`); otherwise the URL without credentials, a
 * `file://` prefix, trailing slashes or `.git`.
 */
export function repositoryKey(url: string): string {
  const gh = parseGitHubRemote(url);
  if (gh) return `github.com/${gh.owner}/${gh.repo}`.toLowerCase();
  return url
    .trim()
    .replace(/^(\w+:\/\/)[^@\s/]+@/, "$1")
    .replace(/^file:\/\//i, "")
    .replace(/\/+$/, "")
    .replace(/\.git$/i, "");
}

/** `owner/repo` for a GitHub URL, else the URL without credentials. */
function describeRemote(url: string): string {
  const gh = parseGitHubRemote(url);
  return gh ? `${gh.owner}/${gh.repo}` : redactUrls(url);
}

async function git(exec: Exec, cwd: string, args: string[]): Promise<string | null> {
  const result = await exec("git", ["-C", cwd, ...args], { timeoutMs: 10_000 });
  return result.code === 0 ? result.stdout.trim() : null;
}

/**
 * The `origin` URL of the checkout whose root is `dir`; null when `dir` is not a checkout's root
 * or has no `origin`. Only `origin` counts: it is the remote a project takes its GitHub
 * repository from (`detectProject`), so a clone of a fork whose `upstream` is the requested
 * repository is not a clone of that repository.
 */
async function checkoutOrigin(exec: Exec, dir: string): Promise<string | null> {
  const root = await git(exec, dir, ["rev-parse", "--show-toplevel"]);
  if (!root || !sameRealPath(root, dir)) return null;
  return (await git(exec, dir, ["remote", "get-url", "origin"])) || null;
}

/**
 * What a clone into `dest` should do: `"clone"` when the folder is missing or empty, `"reuse"`
 * when it is already a checkout whose `origin` is `url` (https and ssh forms of a GitHub
 * repository match). Any other non-empty folder is refused (409 `destination_exists`), naming
 * the repository its `origin` points at when it has one.
 */
export async function cloneDestination(
  exec: Exec,
  dest: string,
  url: string,
): Promise<"clone" | "reuse"> {
  let entries: string[];
  try {
    entries = readdirSync(dest);
  } catch {
    return "clone";
  }
  if (entries.length === 0) return "clone";
  const origin = await checkoutOrigin(exec, dest);
  if (origin && repositoryKey(origin) === repositoryKey(url)) return "reuse";
  const holds = origin ? `holds a clone of ${describeRemote(origin)}` : "is not empty";
  throw conflict(
    `${dest} already exists and ${holds}. Choose another folder, or add it as a local folder.`,
    "destination_exists",
  );
}
