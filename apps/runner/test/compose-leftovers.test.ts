import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type DockerCli,
  defaultProjectName,
  hasComposeFile,
  parseComposeContainers,
  removeComposeLeftovers,
  worktreeFolderOf,
} from "../src/workspace/compose";
import { removeDir, tempDir } from "./helpers";

const HOME = "C:\\Users\\me\\.codeden";
const WT = `${HOME}\\wt\\lms-build`;

/**
 * A scripted docker CLI: `ps` lists `containers` (`<id>\t<project>\t<working dir>`), `network ls`
 * and `volume ls` list one of each per project label, and every call is recorded.
 */
function fakeDocker(containers: string[]): { docker: DockerCli; calls: string[][] } {
  const calls: string[][] = [];
  const docker: DockerCli = async (args) => {
    calls.push(args);
    if (args[0] === "ps") return `${containers.join("\n")}\n`;
    const label = args
      .find((a) => a.startsWith("label="))
      ?.split("=")
      .pop();
    if (args[0] === "network" && args[1] === "ls") return `net-${label}\n`;
    if (args[0] === "volume" && args[1] === "ls") return `${label}_pgdata\n${label}_cache\n`;
    return "";
  };
  return { docker, calls };
}

const removedIds = (calls: string[][]) =>
  calls.filter((c) => c[0] === "rm").flatMap((c) => c.filter((a) => !a.startsWith("--")).slice(1));
const ran = (calls: string[][], ...prefix: string[]) =>
  calls.filter((c) => prefix.every((p, i) => c[i] === p));

describe("Compose projects left in worktrees", () => {
  it("reads the containers docker lists, and names projects as Compose does", () => {
    expect(parseComposeContainers(`a1\t66125dc4\t${WT}\\66125dc4\r\nb2\told\t\n\t\tx\n`)).toEqual([
      { id: "a1", project: "66125dc4", workingDir: `${WT}\\66125dc4` },
      { id: "b2", project: "old", workingDir: "" },
    ]);
    expect(defaultProjectName(`${WT}\\66125dc4`)).toBe("66125dc4");
    expect(defaultProjectName("/home/me/My App.v2/")).toBe("myappv2");
    expect(defaultProjectName("/srv/_build")).toBe("build");
  });

  it("finds the worktree folder a project's working directory is in", () => {
    expect(worktreeFolderOf(HOME, `${WT}\\66125dc4`, true)).toBe(`${WT}\\66125dc4`);
    expect(worktreeFolderOf(HOME, `c:/users/me/.codeden/wt/lms-build/66125dc4/docker`, true)).toBe(
      "c:\\users\\me\\.codeden\\wt\\lms-build\\66125dc4",
    );
    expect(worktreeFolderOf(HOME, `${WT}`, true)).toBeNull();
    expect(worktreeFolderOf(HOME, `${HOME}\\wt\\.trash\\x-1234abcd-abc`, true)).toBeNull();
    expect(worktreeFolderOf(HOME, "C:\\Users\\me\\code\\lms-build", true)).toBeNull();
    expect(worktreeFolderOf("/home/me/.codeden", "/home/me/.codeden/wt/p/s1/app", false)).toBe(
      "/home/me/.codeden/wt/p/s1",
    );
  });

  it("takes down what was started in the worktree being removed, with its own volumes", async () => {
    const { docker, calls } = fakeDocker([
      `c1\t66125dc4\t${WT}\\66125dc4`,
      `c2\t66125dc4\t${WT}\\66125dc4`,
      // The user's own stack, and another session's worktree that still exists.
      `u1\tservices\tC:\\Users\\me\\code\\lms-build`,
      `o1\t7d9fd9f1\t${WT}\\7d9fd9f1`,
    ]);
    const removed = await removeComposeLeftovers({
      home: HOME,
      removing: `${WT}\\66125dc4`,
      docker,
      exists: () => true,
      windows: true,
    });
    expect(removed).toEqual(["66125dc4"]);
    expect(removedIds(calls)).toEqual(["c1", "c2"]);
    expect(ran(calls, "network", "rm")).toEqual([["network", "rm", "net-66125dc4"]]);
    expect(ran(calls, "volume", "rm")).toEqual([
      ["volume", "rm", "66125dc4_pgdata", "66125dc4_cache"],
    ]);
  });

  it("cleans up projects whose worktree is already gone, never one still there", async () => {
    const gone = new Set([`${WT}\\aed61863`.toLowerCase()]);
    const { docker, calls } = fakeDocker([
      `g1\taed61863\t${WT.toLowerCase()}\\aed61863`,
      `k1\tf782a254\t${WT}\\f782a254`,
    ]);
    const removed = await removeComposeLeftovers({
      home: HOME,
      docker,
      exists: (path) => !gone.has(path.toLowerCase()),
      windows: true,
    });
    expect(removed).toEqual(["aed61863"]);
    expect(removedIds(calls)).toEqual(["g1"]);
  });

  it("keeps the volumes of a project named otherwise, and leaves mixed projects alone", async () => {
    const { docker, calls } = fakeDocker([
      // Started from a subfolder named like the user's own `docker` project elsewhere.
      `d1\tdocker\t${WT}\\66125dc4\\docker`,
      // A fixed project name, running from the worktree and from the user's checkout.
      `m1\tlms\t${WT}\\66125dc4`,
      `m2\tlms\tC:\\Users\\me\\code\\lms-build`,
      // No working directory label: nothing tells where it runs.
      `n1\tbare\t`,
    ]);
    const removed = await removeComposeLeftovers({
      home: HOME,
      removing: `${WT}\\66125dc4`,
      docker,
      exists: () => true,
      windows: true,
    });
    expect(removed).toEqual(["docker"]);
    expect(removedIds(calls)).toEqual(["d1"]);
    expect(ran(calls, "network", "rm")).toEqual([["network", "rm", "net-docker"]]);
    expect(ran(calls, "volume")).toEqual([]);
  });

  it("does nothing without Docker, and keeps going when one project can't be removed", async () => {
    const missing: DockerCli = async () => {
      throw Object.assign(new Error("spawn docker ENOENT"), { code: "ENOENT" });
    };
    expect(await removeComposeLeftovers({ home: HOME, docker: missing, windows: true })).toEqual(
      [],
    );

    const { docker: base, calls } = fakeDocker([
      `a\taaaa1111\t${WT}\\aaaa1111`,
      `b\tbbbb2222\t${WT}\\bbbb2222`,
    ]);
    const docker: DockerCli = async (args, timeoutMs) => {
      if (args[0] === "rm" && args.includes("a")) throw new Error("conflict");
      return base(args, timeoutMs);
    };
    const log: string[] = [];
    const removed = await removeComposeLeftovers({
      home: HOME,
      docker,
      exists: () => false,
      windows: true,
      log: (m) => log.push(m),
    });
    expect(removed).toEqual(["bbbb2222"]);
    expect(ran(calls, "volume", "rm")).toEqual([
      ["volume", "rm", "bbbb2222_pgdata", "bbbb2222_cache"],
    ]);
    expect(log.some((m) => m.includes("could not remove compose project aaaa1111"))).toBe(true);
  });
});

describe("finding a Compose file in a worktree", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) removeDir(dir);
  });
  const worktree = (files: string[]): string => {
    const dir = tempDir("codeden-compose-");
    dirs.push(dir);
    for (const file of files) {
      mkdirSync(join(dir, file, ".."), { recursive: true });
      writeFileSync(join(dir, file), "services: {}\n");
    }
    return dir;
  };

  it("looks a few levels down, skipping node_modules and hidden folders", async () => {
    expect(await hasComposeFile(worktree(["docker-compose.yml"]))).toBe(true);
    expect(await hasComposeFile(worktree(["apps/api/compose.yaml"]))).toBe(true);
    expect(await hasComposeFile(worktree(["infra/docker-compose.dev.yml"]))).toBe(true);
    expect(await hasComposeFile(worktree(["a/b/c/d/compose.yml"]))).toBe(false);
    expect(await hasComposeFile(worktree(["node_modules/x/docker-compose.yml"]))).toBe(false);
    expect(await hasComposeFile(worktree([".devcontainer/docker-compose.yml"]))).toBe(false);
    expect(await hasComposeFile(worktree(["README.md", "src/compose.ts"]))).toBe(false);
  });
});
