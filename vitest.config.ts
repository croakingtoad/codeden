import { readdirSync, readFileSync, realpathSync } from "node:fs";
import { availableParallelism, cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { configDefaults, defineConfig } from "vitest/config";
import { WeightedSequencer } from "./vitest.shards.ts";

/**
 * Tests make temp folders under `os.tmpdir()` and compare paths the server and runner
 * canonicalise with `realpath`. On CI runners the temp dir is not canonical: macOS uses
 * `/var/folders/...` (a symlink to `/private/var/...`) and Windows uses an 8.3 short name
 * (`C:\Users\RUNNER~1\...`). Point every worker (and the processes they spawn) at the
 * canonical temp dir so expectations and results agree. `os.tmpdir()` reads these variables
 * on every call.
 */
const canonicalTmp = realpathSync.native(tmpdir());
for (const name of process.platform === "win32" ? ["TEMP", "TMP"] : ["TMPDIR"]) {
  process.env[name] = canonicalTmp;
}

/**
 * Variables CodeDen sets on the processes it starts (the runner's home, the desktop app's
 * installer, a restart's launch info). A shell that inherited them from a running CodeDen would
 * point the suites at its real home and the npm registry instead of their temp homes and fake
 * npm, so every worker starts without them; a test that needs one sets it itself. Switches a
 * developer sets on purpose (`CODEDEN_LIVE`, `CODEDEN_REQUIRE_CLI_DIST`) are kept.
 */
for (const name of [
  "CODEDEN_HOME",
  "CODEDEN_DEPS_INSTALLER",
  "CODEDEN_LAUNCHED_BY",
  "CODEDEN_NO_SWITCH",
]) {
  delete process.env[name];
}

/**
 * Suites that drive real processes with timing-sensitive waits: Fake turns in worktrees and
 * detached runner processes. They compete for CPU and process start-up (PowerShell, tsx) and
 * their waits time out on a loaded machine, so they only run with `pnpm test:slow`, one file at
 * a time per package.
 */
const RUNNER_PROCESS_TESTS = ["test/sessions.test.ts"];
const SERVER_PROCESS_TESTS = ["test/runner-lifecycle.test.ts", "test/restart-recovery.test.ts"];

/**
 * Server suites that start a real runner process with the Fake provider: they call
 * `startHarness` (`apps/server/test/support/harness.ts`) or `startServer` without
 * `runner: false`. Found by reading the test files, so a new suite lands here on its own.
 */
const SERVER_ROOT = fileURLToPath(new URL("./apps/server/", import.meta.url));
const SERVER_RUNNER_TESTS = readdirSync(join(SERVER_ROOT, "test"))
  .filter((file) => file.endsWith(".test.ts"))
  .map((file) => `test/${file}`)
  .filter((file) => !SERVER_PROCESS_TESTS.includes(file))
  .filter((file) => {
    const source = readFileSync(join(SERVER_ROOT, file), "utf8");
    return (
      source.includes("startHarness(") ||
      (source.includes("startServer(") && !source.includes("runner: false"))
    );
  });
/** The server's in-process suites that need fresh modules (see `needsFreshModules`). */
const SERVER_FRESH = needsFreshModules("apps/server").filter(
  (file) => !SERVER_PROCESS_TESTS.includes(file) && !SERVER_RUNNER_TESTS.includes(file),
);
/** Runner suites that build git worktrees and checkpoints, many per test. */
const RUNNER_WORKTREE_TESTS = [
  "test/workspace.test.ts",
  "test/workspace-fork.test.ts",
  "test/workspace-remove.test.ts",
  "test/workspace-clone.test.ts",
  "test/workspace-setup-change.test.ts",
  "test/checkpoints.test.ts",
];

/**
 * The process-heavy suites above (a server, a runner through tsx and git worktrees per suite)
 * get timeouts that leave room for a busy machine: with Vitest's 5 s they timed out whenever
 * other builds kept the machine busy, and a saturated machine still takes up to a minute for
 * some of their tests. The test timeout stays above the harness's 60 s `waitUntil` and 90 s
 * runner-command floor, so a slow wait reports what it waited for; the suites set no lower
 * timeouts of their own. They share the pool with the fast suites: a worker limit of their own
 * would need a phase of their own after the fast suites, which made `pnpm test` 40-50% slower
 * (on a busy machine, `capWorkersWhenBusy` below limits every project instead).
 */
const PROCESS_HEAVY = { testTimeout: 120_000, hookTimeout: 120_000 };

/**
 * The other runner, server and release-script suites still start git and child processes
 * (clones, fake CLIs), which take seconds on a busy machine: more room than Vitest's 5 s default.
 */
const SPAWNS_PROCESSES = { testTimeout: 40_000, hookTimeout: 60_000 };

/**
 * Suites whose clock moves hours ahead must not depend on the time of day CI runs at (#379). A
 * sample of the factory, budget and digest suites runs again with the system clock started just
 * before and just after local midnight (`CODEDEN_TEST_CLOCK`, `apps/server/test/support/
 * clock-setup.ts`). The factory test env runs its own clock from a fixed instant; the rest must
 * hold at any time of day. In-process suites only (a runner process keeps the real clock), and
 * none that pin their own clock (`vi.setSystemTime`).
 */
const CLOCK_SAMPLE = [
  "test/factory-loop.test.ts",
  "test/factory-policy.test.ts",
  "test/factory-unattended.test.ts",
];
const AROUND_MIDNIGHT = ["23:50", "00:05"].map((at) => ({
  extends: "./apps/server/vitest.config.ts",
  test: {
    name: `@codeden/server (clock ${at})`,
    root: "apps/server",
    include: CLOCK_SAMPLE,
    env: { CODEDEN_TEST_CLOCK: at },
    ...SPAWNS_PROCESSES,
  },
}));

/**
 * The in-process Node suites (contracts, providers, server) share their modules between the test
 * files a worker runs instead of importing everything again for each file: importing was a
 * third of `pnpm test`'s time. A file that changes a global or the environment puts it back
 * (`afterEach`, `vi.unstubAllGlobals`, `vi.unstubAllEnvs`). The web suites (jsdom), the suites
 * that start processes, move the clock or load Electron keep their isolation, and so do the
 * files that need modules loaded fresh (`needsFreshModules`).
 */
const SHARED_MODULES = { isolate: false };

/**
 * The test files under `<root>/test` that need their modules loaded fresh: they mock a module
 * (`vi.mock`, `vi.doMock`) or set something up before the modules load (`vi.hoisted`). Sharing
 * modules, a mock would reach the other files of its worker, and a module another file had
 * already imported would be neither mocked nor see the setup (a fake `SpeechRecognition` the
 * voice engines look up once); so these run isolated, in a project of their own. Found by
 * reading the files, so a new one lands there on its own.
 */
function needsFreshModules(root: string): string[] {
  const dir = fileURLToPath(new URL(`./${root}/`, import.meta.url));
  return testFiles(root).filter((file) =>
    /\bvi\.(mock|doMock|hoisted)\(/.test(readFileSync(join(dir, file), "utf8")),
  );
}

/** The test files under `<root>/test`, as `test/...` paths. */
function testFiles(root: string): string[] {
  const dir = fileURLToPath(new URL(`./${root}/test/`, import.meta.url));
  return readdirSync(dir, { recursive: true, encoding: "utf8" })
    .map((file) => `test/${file.replaceAll("\\", "/")}`)
    .filter((file) => /\.test\.tsx?$/.test(file));
}

/**
 * A suite as two projects: its files sharing modules, and the ones that need fresh modules
 * isolated (`<name> (isolated)`). The second also excludes every other file: a config it extends
 * keeps its own `include`, which Vitest merges with this one.
 */
function sharedModules(name: string, root: string, more: { extends?: string } = {}) {
  const fresh = needsFreshModules(root);
  const others = testFiles(root).filter((file) => !fresh.includes(file));
  return [
    {
      ...more,
      test: {
        name,
        root,
        exclude: [...configDefaults.exclude, ...fresh],
        ...SHARED_MODULES,
      },
    },
    {
      ...more,
      test: {
        name: `${name} (isolated)`,
        root,
        include: fresh,
        exclude: [...configDefaults.exclude, ...others],
      },
    },
  ];
}

/** The fast suites: `pnpm test`, CI and the release run these. */
const FAST = [
  { test: { name: "@codeden/contracts", root: "packages/contracts", ...SHARED_MODULES } },
  ...sharedModules("@codeden/providers", "packages/providers"),
  // jsdom keeps the DOM, custom elements and listeners a file leaves behind: isolated.
  "apps/web",
  "apps/cli",
  {
    test: { name: "@codeden/desktop", root: "apps/desktop", include: ["test/**/*.test.ts"] },
  },
  {
    test: { name: "scripts", root: "scripts", include: ["**/*.test.mjs"], ...SPAWNS_PROCESSES },
  },
  {
    test: {
      name: "@codeden/runner",
      root: "apps/runner",
      exclude: [...configDefaults.exclude, ...RUNNER_PROCESS_TESTS, ...RUNNER_WORKTREE_TESTS],
      ...SPAWNS_PROCESSES,
    },
  },
  {
    test: {
      name: "@codeden/runner (worktrees)",
      root: "apps/runner",
      include: RUNNER_WORKTREE_TESTS,
      ...PROCESS_HEAVY,
    },
  },
  {
    extends: "./apps/server/vitest.config.ts",
    test: {
      name: "@codeden/server",
      root: "apps/server",
      exclude: [
        ...configDefaults.exclude,
        ...SERVER_PROCESS_TESTS,
        ...SERVER_RUNNER_TESTS,
        ...SERVER_FRESH,
      ],
      ...SPAWNS_PROCESSES,
      ...SHARED_MODULES,
    },
  },
  {
    extends: "./apps/server/vitest.config.ts",
    test: {
      name: "@codeden/server (isolated)",
      root: "apps/server",
      include: SERVER_FRESH,
      ...SPAWNS_PROCESSES,
    },
  },
  {
    extends: "./apps/server/vitest.config.ts",
    test: {
      name: "@codeden/server (runner)",
      root: "apps/server",
      include: SERVER_RUNNER_TESTS,
      ...PROCESS_HEAVY,
    },
  },
  ...AROUND_MIDNIGHT,
];

/**
 * The real-process suites: slow, and the main source of flaky failures, so they are opt-in
 * (`pnpm test:slow`, i.e. `vitest run --mode slow`) and not part of CI or the release. Run them
 * when working on the runner's processes.
 */
const SLOW = [
  {
    test: {
      name: "@codeden/runner (processes)",
      root: "apps/runner",
      include: RUNNER_PROCESS_TESTS,
      fileParallelism: false,
    },
  },
  {
    extends: "./apps/server/vitest.config.ts",
    test: {
      name: "@codeden/server (processes)",
      root: "apps/server",
      include: SERVER_PROCESS_TESTS,
      fileParallelism: false,
    },
  },
];

/** The share of the machine's CPU time that was idle over the next `ms` (0 to 1). */
async function idleShare(ms: number): Promise<number> {
  const sample = () =>
    cpus().reduce(
      (sum, { times: t }) => ({
        idle: sum.idle + t.idle,
        all: sum.all + t.user + t.nice + t.sys + t.idle + t.irq,
      }),
      { idle: 0, all: 0 },
    );
  const before = sample();
  await new Promise((resolve) => setTimeout(resolve, ms));
  const after = sample();
  const all = after.all - before.all;
  return all > 0 ? (after.idle - before.idle) / all : 1;
}

/**
 * On a machine other builds already keep busy (factory builders and reviewers running
 * `pnpm test` side by side), run a quarter of the CPUs' worth of workers instead of one per
 * CPU. With a worker per CPU on top of that load, the process-heavy suites starved each other
 * past their timeouts, and Vitest's own workers could not start within its fixed 60 s.
 * `VITEST_MAX_WORKERS` (which Vitest reads for every project) or `--maxWorkers` still wins.
 *
 * Vitest evaluates this file again for each inline project with its own Vite config (they
 * extend it by default), while the other projects resolve at the same time. So the machine is
 * measured once per process and every evaluation shares that answer: a second measurement could
 * set the variable halfway through, leaving the projects resolved before it with the default
 * worker count, and Vitest refuses projects with different `maxWorkers` in the same group.
 */
function capWorkersWhenBusy(): Promise<void> {
  const run = globalThis as { codedenBusyCheck?: Promise<void> };
  run.codedenBusyCheck ??= checkBusy();
  return run.codedenBusyCheck;
}

async function checkBusy(): Promise<void> {
  if (process.env.VITEST_MAX_WORKERS) return;
  if (process.argv.some((arg) => arg.startsWith("--maxWorkers"))) return;
  const idle = await idleShare(300);
  if (idle >= 0.5) return;
  const workers = Math.max(2, Math.floor(availableParallelism() / 4));
  process.env.VITEST_MAX_WORKERS = String(workers);
  console.log(`The machine is busy (${Math.round(idle * 100)}% idle): ${workers} test workers.`);
}

export default defineConfig(async ({ mode }) => {
  await capWorkersWhenBusy();
  return {
    test: {
      passWithNoTests: true,
      projects: mode === "slow" ? SLOW : FAST,
      // CI's `--shard` split by weight (`vitest.shards.ts`).
      sequence: { sequencer: WeightedSequencer },
    },
  };
});
