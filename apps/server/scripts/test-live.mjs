#!/usr/bin/env node
// Run the live end-to-end tests: real Claude/Codex sessions through server + runner + MCP:
//   pnpm --filter @codeden/server test:live [-- -t claude]
// pnpm passes the `--` on; vitest ignores everything after one, so drop a single leading `--`.
// --dir (not a `test/live` filter) so a file filter like `github` narrows rather than adds files.
import { spawnSync } from "node:child_process";
import { createRequire } from "node:module";
import path from "node:path";

const require = createRequire(import.meta.url);
const vitest = path.join(path.dirname(require.resolve("vitest/package.json")), "vitest.mjs");
const args = process.argv.slice(2);
if (args[0] === "--") args.shift();
const result = spawnSync(process.execPath, [vitest, "run", "--dir", "test/live", ...args], {
  stdio: "inherit",
  env: { ...process.env, CODEDEN_LIVE: "1" },
});
process.exit(result.status ?? 1);
