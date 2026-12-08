import { execFile } from "node:child_process";
import type { Dirent } from "node:fs";
import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import { join } from "node:path";
import { pathIsInside } from "../process/inside";

/**
 * Docker Compose projects agents started in CodeDen worktrees (#704). An agent that runs
 * `docker compose up -d` in its worktree (a database for its tests, say) leaves containers,
 * a network and volumes behind that outlive the session and the worktree: in a factory they pile
 * up by the dozen, using disk space and Docker's pool of network address ranges. Compose labels
 * what it creates with the project's name and working directory, so what was started from a
 * worktree can be told apart from everything else.
 */

/** Runs the docker CLI with `args` for its standard output; rejects when it fails (tests fake it). */
export type DockerCli = (args: string[], timeoutMs: number) => Promise<string>;

const PROJECT_LABEL = "com.docker.compose.project";
const WORKING_DIR_LABEL = "com.docker.compose.project.working_dir";
const LIST_TIMEOUT_MS = 15_000;
const REMOVE_TIMEOUT_MS = 30_000;

/** The docker CLI on this machine's PATH. */
export const systemDocker: DockerCli = (args, timeoutMs) =>
  new Promise((resolve, reject) => {
    execFile(
      "docker",
      args,
      { windowsHide: true, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024 },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });

/** A container Compose made: its id, its project's name and the project's working directory. */
export interface ComposeContainer {
  id: string;
  project: string;
  /** Empty when the container has no working directory label (very old Compose versions). */
  workingDir: string;
}

/** Parse `docker ps` lines of `<id>\t<project>\t<working dir>` (`LIST_FORMAT`). */
export function parseComposeContainers(output: string): ComposeContainer[] {
  return output.split(/\r?\n/).flatMap((line) => {
    const [id = "", project = "", workingDir = ""] = line.split("\t");
    if (!id.trim() || !project.trim()) return [];
    return [{ id: id.trim(), project: project.trim(), workingDir: workingDir.trim() }];
  });
}

const LIST_FORMAT = `{{.ID}}\t{{.Label "${PROJECT_LABEL}"}}\t{{.Label "${WORKING_DIR_LABEL}"}}`;

/**
 * The name Compose gives a project that doesn't set one: its folder's name, lowercased, keeping
 * letters, digits, `_` and `-`, and starting with a letter or digit.
 */
export function defaultProjectName(dir: string): string {
  const base =
    dir
      .replace(/[\\/]+$/, "")
      .split(/[\\/]/)
      .pop() ?? "";
  return base
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "")
    .replace(/^[^a-z0-9]+/, "");
}

/** Forward slashes, single, none at the end; the case kept. */
const slashed = (path: string) => path.replace(/[\\/]+/g, "/").replace(/\/$/, "");

/**
 * The CodeDen worktree folder `dir` is in (`<home>/wt/<project>/<session>`, spelled as in
 * `dir`), or null when it isn't in one.
 */
export function worktreeFolderOf(home: string, dir: string, windows: boolean): string | null {
  const wt = `${slashed(home)}/wt`;
  if (!dir || !pathIsInside(wt, dir, windows)) return null;
  const [project, session] = slashed(dir).slice(wt.length).split("/").filter(Boolean);
  if (!project || !session || project === ".trash") return null;
  const folder = `${slashed(dir).slice(0, wt.length)}/${project}/${session}`;
  return windows ? folder.replace(/\//g, "\\") : folder;
}

/** A Compose file's name: `compose.yaml`, `docker-compose.yml`, `docker-compose.dev.yml`, ... */
const COMPOSE_FILE = /^(docker-)?compose([.-][\w.-]+)?\.ya?ml$/i;

/**
 * Whether `dir`, or a folder at most `depth` levels below it, holds a Compose file: the only way
 * an agent can have started a Compose project there. Hidden folders and `node_modules` are
 * skipped, and links are never followed.
 */
export async function hasComposeFile(dir: string, depth = 3): Promise<boolean> {
  let level = [dir];
  for (let d = 0; d <= depth && level.length > 0; d++) {
    const next: string[] = [];
    for (const folder of level) {
      const entries: Dirent[] = await readdir(folder, { withFileTypes: true }).catch(() => []);
      for (const entry of entries) {
        if (entry.isFile() && COMPOSE_FILE.test(entry.name)) return true;
        if (!entry.isDirectory() || entry.name.startsWith(".") || entry.name === "node_modules")
          continue;
        next.push(join(folder, entry.name));
      }
    }
    level = next;
  }
  return false;
}

export interface ComposeCleanupOptions {
  /** The CodeDen home: worktrees are `<home>/wt/<project>/<session>`. */
  home: string;
  /** A worktree about to be deleted: what was started in it is taken down too. */
  removing?: string;
  docker?: DockerCli;
  /** Whether a folder still exists (tests). */
  exists?: (path: string) => boolean;
  /** Compare paths as Windows does (tests). Default: this platform. */
  windows?: boolean;
  log?: (message: string) => void;
}

/**
 * Take down the Compose projects started in CodeDen worktrees that are going away: the one
 * `removing` names, and any whose folder is already gone (left before this cleanup existed, or
 * when Docker wasn't running at the removal). A project counts only when every one of its
 * containers was started there, so a project that also runs anywhere else is left alone.
 *
 * Its containers are removed with their anonymous volumes, then its networks (one something else
 * still uses stays). Its named volumes go only when the project carries the worktree folder's
 * own name, as Compose names a project started at the worktree's root: a project with a name of
 * its own, or started from a subfolder named like one elsewhere (`docker`), may share its volumes
 * with the user's own copy of the project, so they stay.
 *
 * Returns the names of the projects taken down. Never throws: without Docker, or with its
 * engine not running, it does nothing.
 */
export async function removeComposeLeftovers(opts: ComposeCleanupOptions): Promise<string[]> {
  const docker = opts.docker ?? systemDocker;
  const windows = opts.windows ?? process.platform === "win32";
  const exists = opts.exists ?? existsSync;
  let containers: ComposeContainer[];
  try {
    const args = ["ps", "--all", "--filter", `label=${PROJECT_LABEL}`, "--format", LIST_FORMAT];
    containers = parseComposeContainers(await docker(args, LIST_TIMEOUT_MS));
  } catch {
    return [];
  }
  const owner = (workingDir: string): string | null => {
    if (!workingDir) return null;
    if (opts.removing && pathIsInside(opts.removing, workingDir, windows)) return opts.removing;
    const folder = worktreeFolderOf(opts.home, workingDir, windows);
    return folder && !exists(folder) ? folder : null;
  };
  const projects = new Map<string, ComposeContainer[]>();
  for (const c of containers) projects.set(c.project, [...(projects.get(c.project) ?? []), c]);
  const removed: string[] = [];
  for (const [project, list] of projects) {
    const folders = new Set(list.map((c) => owner(c.workingDir)));
    const [folder] = folders;
    if (folders.size !== 1 || !folder) continue;
    if (await takeDown(docker, project, list, folder, opts.log)) removed.push(project);
  }
  return removed;
}

const ids = (output: string) =>
  output
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);

async function takeDown(
  docker: DockerCli,
  project: string,
  containers: ComposeContainer[],
  folder: string,
  log?: (message: string) => void,
): Promise<boolean> {
  try {
    await docker(["rm", "--force", "--volumes", ...containers.map((c) => c.id)], REMOVE_TIMEOUT_MS);
  } catch (error) {
    log?.(`docker: could not remove compose project ${project}: ${(error as Error).message}`);
    return false;
  }
  const label = `label=${PROJECT_LABEL}=${project}`;
  const networks = ids(
    await docker(["network", "ls", "--quiet", "--filter", label], LIST_TIMEOUT_MS).catch(() => ""),
  );
  if (networks.length > 0) {
    await docker(["network", "rm", ...networks], REMOVE_TIMEOUT_MS).catch(() => undefined);
  }
  const own = project === defaultProjectName(folder);
  const volumes = own
    ? ids(
        await docker(["volume", "ls", "--quiet", "--filter", label], LIST_TIMEOUT_MS).catch(
          () => "",
        ),
      )
    : [];
  if (volumes.length > 0) {
    await docker(["volume", "rm", ...volumes], REMOVE_TIMEOUT_MS).catch(() => undefined);
  }
  const what = [
    `${containers.length} container(s)`,
    ...(networks.length > 0 ? [`${networks.length} network(s)`] : []),
    ...(volumes.length > 0 ? [`${volumes.length} volume(s)`] : []),
  ];
  log?.(`docker: removed compose project ${project} (${what.join(", ")}) started in ${folder}`);
  return true;
}
