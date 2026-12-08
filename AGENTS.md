# CodeDen: agent guide

CodeDen is a local-first harness for coding agents. **`docs/DESIGN.md` is the locked design and the source of truth.** Read the relevant sections before changing behaviour; anything in its "Locked decisions" table needs a design discussion first.

## Layout

```
apps/
  server/     Hono server: security, SQLite event log + projections (Drizzle), UI WebSocket, RunnerClient
  runner/     Runner process: provider sessions, event journal, lock file, WebSocket protocol server
  web/        React 19 + Vite SPA (Tailwind v4, shadcn/ui, TanStack Router + Query, Zustand)
  cli/        The published `codeden` package: CLI entry, bundles server + runner + web with tsdown
  desktop/    The desktop app (Electron): main process, preload bridge, server host, electron-builder packaging
packages/
  contracts/  zod schemas for everything that crosses a boundary (events, entities, protocols, settings)
  providers/  ProviderAdapter / ProviderSession interfaces, the Fake provider, the Claude Code, Codex and OpenCode adapters, a generic ACP client and the Cursor and Gemini CLI adapters on it
docs/DESIGN.md
changes/      Changelog fragments: one file per user-facing change, assembled into CHANGELOG.md at release
scripts/release/  bump-version.mjs (the Release workflow's version bump) and changes.mjs (fragments)
```

Key entry points:
- Contracts: `packages/contracts/src/` (agent events `agent-events.ts`, items `items.ts`, runner protocol `runner/`, UI WebSocket `ws.ts`, persisted events `events.ts`, work/conflicts `work.ts`, factory `factory.ts`).
- Server: `apps/server/src/server.ts` (`startServer({ port, dataDir, token })`), dev entry `src/dev.ts`.
- Runner: `apps/runner/src/runner.ts` (`startRunner`), process entry `src/main.ts`.
- Web shell: `apps/web/src/components/shell/`.
- CLI: `apps/cli/src/cli.ts`.
- Desktop: `apps/desktop/src/main/main.ts` (entry), `desktop-app.ts` (wiring), `src/server/host.ts` (server child), `src/preload/preload.ts` (`window.codedenDesktop`); the UI side is `apps/web/src/lib/platform-desktop.ts`. User guide: `docs/desktop.md`.

## Commands

Node 24+ and pnpm 10 (`corepack enable`).

| Command | What it does |
|---|---|
| `pnpm install` | Install the workspace |
| `pnpm dev` | Server on 127.0.0.1:4318 (data in `.codeden-dev/`, Fake provider on) + Vite on http://localhost:5173 |
| `pnpm build` | Build the web app, then bundle `apps/cli/dist` |
| `pnpm typecheck` | `tsc --noEmit` in every package |
| `pnpm lint` / `pnpm format` | Biome check / Biome fix + format |
| `pnpm test` | Vitest, the fast suites (what CI and the release run) |
| `pnpm test:slow` | The real-browser and real-process suites (Chromium, terminals, detached runners). Not in CI; run them when working in those areas |
| `pnpm e2e` | Not in CI. Build the web app and the CLI, then Playwright (`apps/web/e2e`) against a real server + runner with an isolated home and the Fake provider; the update spec also runs the built CLI against a local fake npm registry (first run: `pnpm --filter @codeden/web exec playwright install chromium`) |
| `pnpm desktop:dev` | Build the web UI and the desktop bundle, then run the desktop app from the checkout with home `.codeden-dev/` and the Fake provider (attaches to `pnpm dev`'s server when it runs). Pass options after `--`, e.g. `pnpm desktop:dev -- --home <dir>` |
| `pnpm desktop:build` | `pnpm build`, then the unpacked desktop app for this OS in `apps/desktop/release/` (`pnpm desktop:dist` builds the installers) |
| `pnpm e2e:desktop` | `pnpm desktop:build`, then Playwright's Electron smoke test against the unpacked app with an isolated home and the Fake provider (plus a local update feed test on Windows). Separate from `pnpm e2e` because packaging is slow |
| `VITE_CODEDEN_MOCK=1 pnpm --filter @codeden/web dev` | The UI against the in-memory mock client, no server needed (dev only; builds always use the real server) |
| `pnpm db:generate` | Generate a Drizzle migration after editing a table file `apps/server/src/db/schema-*.ts` (`schema.ts` is the barrel that re-exports them). The snapshots must stay one chain (`apps/server/test/migration-chain.test.ts` checks it): if `main` gained a migration since you generated yours, delete your migration's folder after rebasing and run `pnpm db:generate` again so yours sits on top. Don't use `--ignore-conflicts`, which writes a merge snapshot with two parents. To repair a fork that already reached `main`, change only the newer snapshots (their `prevIds`, and add the other branch's entities to `ddl`), never a shipped `migration.sql`, then check that `pnpm db:generate` reports no changes and `pnpm --filter @codeden/server exec drizzle-kit check` passes |
| `node apps/cli/dist/cli.js --home <dir>` | Run the built CLI (`doctor`, `update`, `stop`, `--port`, `--no-open`). A repository build never switches versions; self-update is tested with the fake registry in `apps/cli/test/support/` |

## Conventions

- **Contracts first.** Any new message, event, entity or setting is added to `packages/contracts` (with JSDoc and a round-trip test) before it is used. Validate at boundaries with the shared schemas.
- **Plain TypeScript**, strict, ESM. **No Effect**, no clever abstractions; mainstream patterns that other agents can follow.
- **Small modules:** keep files under ~400 lines; split by concern.
- **Honest capabilities:** UI and orchestration read `ProviderCapabilities`, never branch on a provider id.
- **Heavy UI code loads on demand.** Pages are lazy routes, and the terminal, diff viewer and code editor come from `apps/web/src/components/on-demand.tsx`; never import those libraries statically from anything the web app's entry reaches. `apps/web/test/entry-chunk.test.ts` checks it. See `apps/web/README.md`.
- **Events are append-only.** Projections are written in the same transaction as their event (`apps/server/src/events/`), so they can be rebuilt from the log.
- **Security:** server and runner bind 127.0.0.1 only; every request needs the install token; never log or persist tokens in transcripts.
- **Tests: the absolute minimum, core functionality only.** The bar is that the app installs and its core works; CI checks exactly that (typecheck, lint, `pnpm test`, build, the packed CLI installed and started). A test earns its place only when it guards core functionality that is easy to get wrong and costly when wrong: security checks (the risk classifier, permissions, tokens, network access, secrets), anything that can lose or corrupt data (the event log and projections, migrations, the runner's journal), contracts round-trips, provider event parsers, the core session flow (start a session, run a turn, approvals, queues, worktrees and checkpoints), the factory's merge gates and limits, and installing and updating. Never test presentation or features outside that core (voice and dictation, themes, labels and wording, layout, tooltips, toasts, pickers and other UI conveniences): when you meet such a test, delete it rather than fix or extend it. Don't add end-to-end, real-browser or real-process tests for a feature unless asked, and keep `pnpm test` fast and deterministic (no real timers or races; use the Fake provider, never live agent turns). Bugs users hit get an issue and a fix, with a regression test only when the logic is core.
- **Process-heavy suites get room for a busy machine.** `startHarness` (`apps/server/test/support/harness.ts`), and `startServer` without `runner: false`, start a real runner process with the Fake provider, plus git worktrees. `vitest.config.ts` finds those server files by reading them and runs them as the `@codeden/server (runner)` project, beside the runner's worktree suites (`@codeden/runner (worktrees)`, a list in the config), with 120 s test and hook timeouts (and no lower ones in the files). The harness's `waitUntil` waits 60 s, and its server gives runner commands at least 90 s (`runnerRequestTimeoutFloorMs`), so the product's own 5-30 s deadlines don't fire first. They stay in `pnpm test` and CI, in the shared pool: a worker limit of their own would need a phase of their own after the fast suites (Vitest 5), which made the run 40-50% slower. Instead, when the machine is already busy at start (under half idle), the config runs a quarter of the CPUs' worth of workers for every project. The other runner, server and release-script suites get 40 s, the web suites 15 s. Reach for the harness only when the test is about the server and the runner together (sessions, turns, worktrees, MCP over a live runner). For server logic, prefer services over a real SQLite database with a scripted `RunnerPort` (`support/factory-env.ts`, `support/github-env.ts`) or `startServer({ runner: false })`; those stay in the fast pool. Wait on the condition with `waitUntil` and a generous deadline, never a fixed sleep or a tight timer. `node scripts/test-under-load.mjs` runs three `pnpm test` at once, as parallel factory builds do, to check for timing flakes.
- **In-process suites share modules between files.** The contracts, providers and in-process server suites run with `isolate: false` (`vitest.config.ts`): a worker imports each module once for all the files it runs. The web suites stay isolated (jsdom keeps what a file leaves in the DOM). So a test that stubs a global or an environment variable, or switches to fake timers, puts it back (`vi.unstubAllGlobals`, `vi.unstubAllEnvs`, `vi.useRealTimers` in `afterEach`), and module-level state is not fresh per file. A file that mocks a module (`vi.mock`, `vi.doMock`) or sets something up before the modules load (`vi.hoisted`) runs isolated: the config finds those by reading the files and runs them as `<suite> (isolated)`. CI splits `pnpm test` over 3 machines (`--shard`), so a file must pass alongside any others, in any order.
- **Tests don't depend on the time of day.** The factory test env (`apps/server/test/support/factory-env.ts`) runs the process clock from a fixed instant (`TEST_START` in `support/test-clock.ts`, mid-morning local time), so a test can move it hours ahead without crossing midnight into the daily digest, counters and budget; a test about day boundaries starts near midnight on purpose (`createFactoryEnv({ startAt })`). Elsewhere, pin the clock (`vi.setSystemTime`) instead of building on the real `Date.now()` when a test moves time by hours. `CODEDEN_TEST_CLOCK=23:50` starts the server suites' system clock at that local time, and `pnpm test` runs a sample of the factory, budget and digest suites at 23:50 and 00:05 (`@codeden/server (clock …)`).
- **Agent sessions don't inherit CodeDen's internal `CODEDEN_*` variables** (its home, its installer and the like; `packages/providers/test/agent-env.test.ts` keeps it so), and the root `vitest.config.ts` drops them for every worker as well. Run the tests as they are: there's no need to look for those variables first.
- **Never mention other harnesses or products as inspiration** anywhere: code, comments, docs, commits. Describe CodeDen on its own terms.
- **Commits:** conventional commits (`feat(server): ...`, `fix(runner): ...`, `chore: ...`), one logical change per commit. `pnpm typecheck && pnpm lint && pnpm test` must pass.
- **Changelog notes are fragments.** A user-facing change adds its note as its own file, `changes/<issue>-<slug>.md` (front matter `section: added | changed | deprecated | removed | fixed | security`, then `- ` bullets in the style of `CHANGELOG.md`). Never edit `CHANGELOG.md` for unreleased work, so pull requests never conflict on it. Docs-only and internal changes need no note. Format: `changes/README.md`; `pnpm test` checks it.
- Generated files: `apps/server/drizzle/` (migrations, via drizzle-kit) and `apps/web/src/components/ui/` (shadcn). Add shadcn components with `pnpm dlx shadcn@latest add <name>` from `apps/web`.

## Releasing

The published package is `apps/cli` (`codeden` on npm). `.github/workflows/release.yml` builds, tests, checks versions, publishes and creates a GitHub Release.

1. **Actions > Release > Run workflow** on `main`, and pick **patch**, **minor** or **major**. The workflow runs `scripts/release/bump-version.mjs`, which bumps `apps/cli/package.json`, `apps/desktop/package.json` and `SOURCE_VERSION` in `packages/contracts/src/version.ts` (a test keeps them in sync), assembles the fragments in `changes/` into the new version's section of `CHANGELOG.md` (grouped by section) and deletes them, staging the removal. After typecheck, lint, tests and the build pass, it pushes a `chore(release): X.Y.Z` commit to `main` with its `vX.Y.Z` tag in one atomic push, then releases. Add a fragment in `changes/` as changes land; `pnpm changelog:preview` prints the section the next release would add and changes nothing.
2. Pushing a `vX.Y.Z` tag yourself still releases: run `node scripts/release/bump-version.mjs <patch|minor|major>` and commit what it changed and staged, then tag. The tag must match the package version or the workflow fails.
3. The workflow publishes with `npm publish --provenance --access public` using **npm Trusted Publishing** (OIDC): the `codeden` package on npmjs.com trusts `leonvanzyl/codeden` + `release.yml`, so no token secret is needed. It then creates the GitHub Release as a **draft** with the packed `.tgz`. Provenance requires a public repository. A `desktop` matrix job (Windows, macOS, Linux) then builds the desktop installers and attaches them with the updater metadata (`latest*.yml`, blockmaps) to the same release, and a final `publish` job makes the release public once all three are attached (desktop apps read the latest published release, so they never see one without its update files; if a desktop job fails, re-run it and the release publishes when everything has succeeded). Signing is optional: repository secrets `CSC_LINK`/`CSC_KEY_PASSWORD` (Windows .pfx or macOS Developer ID .p12) and `APPLE_ID`/`APPLE_APP_SPECIFIC_PASSWORD`/`APPLE_TEAM_ID` (notarization); without them the installers are unsigned, and unsigned macOS builds can't update themselves.
4. To rehearse, pick **dry-run** instead: it builds and packs and uploads the tarball and installers as artifacts, without changing the version or publishing. Preview the changelog section locally with `pnpm changelog:preview`.
