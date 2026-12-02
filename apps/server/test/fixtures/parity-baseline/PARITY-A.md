# Parity gate: PR A (tracker seam) against the baseline

Recorded 2026-12-02 for CDEN-22 (PRD §8, NFR-1, NFR-2, NFR-7). Compared with `BASELINE.md`
(CDEN-9, v0.7.12 at `caebbedd`). This run replaces the dry run on `bf69b2bd`: every number
below comes from this run.

## 1. Commit under test

`5c068dd63dac6f50192f7e112d8ff1e6e52ea2ce` (`origin/epic/cden-2-pr-a`: PR A with CDEN-86,
CDEN-83 and CDEN-91 on top). The evidence below was gathered on it.

The live GitHub test (§3) was run again on `40d1eb96`. Its only change over `5c068dd6` is the
CDEN-92 fix, in the test file only.

## How it was run

The same method as the baseline:

- CodeDen from this checkout, unchanged: `apps/server/src/dev.ts` (Fake provider on) with an
  isolated `CODEDEN_HOME` and its own port, `127.0.0.1` only.
- GitHub token: the `gh` CLI login.
- Test repo: a new throwaway private repository (named `parity-sandbox` here; logins, repository
  names and local paths are replaced). Two issues existed before the project was added, as in
  the baseline.
- HTTP API calls with the install token stood in for the UI clicks. Human actions on GitHub
  (new issues, labels, title edit, comment, PR, rename) were made with the `gh` CLI.
- Agent tools (`list_issues`, `get_issue`, `triage_issue`, `create_issue`, `comment_on_issue`,
  `report_triage`, `attach_evidence`) were called over the real `/mcp` endpoint by a small
  scripted MCP client (the MCP SDK client), with a per-session token inserted into `mcp_tokens`
  exactly as `McpTokenStore.mint` does, for the real PM session and the real issue session. The
  PM and the issue session ran on the Fake provider (`settings.providers.{pm,agent}: fake`).
- The software-factory item ran its builder on the real Claude Code provider and its reviewer on
  the real Codex provider (`builderProvider` / `reviewerProvider: auto`).
- GitHub requests were counted by a Node preload that wraps `globalThis.fetch` and appends one
  JSON line per request to `api.github.com`: time, method, path and query, status. No headers or
  bodies.
- To keep the checklist short, some steps asked for the next poll with
  `POST /api/projects/:id/github/sync` instead of waiting for the timer. The idle window did not.

## 2. Automated results

| Command | Result |
|---|---|
| `pnpm install --frozen-lockfile` | pass |
| `pnpm typecheck` | pass (0 errors) |
| `pnpm lint` | pass (Biome: 2179 files, 0 errors, 7 infos) |
| `pnpm build` | pass |
| `pnpm desktop:build` | pass (unpacked Linux app) |
| `pnpm test` (root, the CI command) | pass: 640 files passed, 11 skipped; 5090 tests passed, 44 skipped (117 s). Includes the NFR-1 replay test and the tracker contract suite |
| `pnpm test:slow` | 28 passed, 1 failed, 48 skipped, on both runs. The failure is CDEN-89 (below) and only CDEN-89 |
| `pnpm check:tracker-kind` | pass: 0 issue-behaviour sites outside the adapter, 44 listed code-host checks |
| TestTracker e2e (`apps/server/test/test-tracker-e2e.test.ts`) | pass: 4 tests |

**CDEN-89.** `apps/server/test/runner-e2e.test.ts` "keeps the runner alive across a server restart
and reattaches" expects exactly `runner.disconnected, runner.connected` and gets an
`inbox.updated` between them. It failed in both `test:slow` runs here. The dry run showed that it
fails the same way at the baseline commit (`caebbedd`), so it is pre-existing and not caused by
PR A. It is the only test that is not green.

## 3. Live GitHub test

`CODEDEN_LIVE=1 CODEDEN_LIVE_GITHUB=1 pnpm exec vitest run test/live/github.live.test.ts` (in
`apps/server`), 1 test (issue → Fake session in a worktree → `create_pull_request` with
`Fixes #N` → `attach_evidence` with a PNG → commit statuses polled as checks → squash merge →
"Resolved by" and the issue closed):

- Run 1: **fail** at step 5. The test posts a `pending` commit status and syncs at once;
  `pr.checks.state` was still `none` (`expected 'none' to be 'pending'`,
  `github.live.test.ts:289`). Everything before it passed (PR opened, evidence posted).
- Run 2, same sandbox repository (`CODEDEN_LIVE_GITHUB_REPO`): **pass**.
- Run 3, on `40d1eb96` (CDEN-92 fix), 2026-12-02 13:54Z, same sandbox repository: **pass**
  (1 file, 1 test passed, 0 failed, 26 s).

The failure is a read right after a write to GitHub, not a seam change (checks are code-host
code). Filed as CDEN-92 (blocks CDEN-22). All three runs used the same sandbox repository; run 3
created none. It could not be deleted: the `gh` login has no `delete_repo` scope.

(`pnpm --filter @codeden/server test:live -- github`, the command in the test's header, runs every
live file, not only the GitHub one; its other provider tests need tools this machine does not
have. Only the GitHub file counts for this AC.)

## 4. Grep for kind checks the script cannot see (CDEN-88)

Over `apps/*/src` and `packages/*/src`, tests excluded:

| Form | Hits outside the adapter |
|---|---|
| `.includes(` on a kind | 3, none a tracker or project kind: `apps/desktop/src/main/diagnostics.ts:63` (diagnostic reasons), `apps/web/src/components/agents/config-files-view.tsx:84,147` (config-file kinds) |
| `["github"].includes(…)`, `new Set(["github"…])`, `"github" in …` | 0 |
| template literal with `github` and a kind (`${…kind…}`) | 0 |
| aliased constants (`const X = "github"`, `import { … as … }` of a kind constant) | 0 |
| lookup maps indexed by a project or tracker kind (`[project.kind]`, `Record<TrackerKind…>`) | 0. The only map keyed by tracker kind is the registry itself (`services/trackers/registry.ts`) |
| `*Kind === "github"`, `kind ?? "github"` | 0 |
| registry lookup by a literal kind (`trackers.get("github")`) | 1, `apps/server/src/services/github/github-service.ts:127`: the GitHub service passes the GitHub tracker's shared issue listing to its own PR sync (`takeListedPulls`). Code-host wiring, not an issue-behaviour branch (CDEN-14) |

Every `kind === "github"` / `!== "github"` site in product code is one of the 44 code-host checks
that `pnpm check:tracker-kind` lists with a reason. No issue-behaviour branch on GitHub was found
outside `apps/server/src/services/trackers/github/`, also not in the files that CDEN-83 and
CDEN-91 changed.

## 5. Manual parity checklist

| # | Item | Baseline | PR A | Notes (PR A run) |
|---|---|---|---|---|
| 1 | First import is silent | pass | pass | Two issues existed before the project was added. The import made the same 2 REST calls (open issues, issues closed in the last 30 days) and appended one `github.synced`; no `issue.*` events, no notices, no automation runs. |
| 2 | `issue.opened` events, notices, automations, `labels` filter | pass | pass | #3 (label `parity-bug`) and #4 (no label) each gave `issue.opened` and an `issue.opened` notice to the PM. The automation on `issue.opened` filtered to `labels: [parity-bug]` ran for #3 and not for #4. The issue-triage automation ran for both. |
| 3 | `issue.labeled` and `labels` filter | pass | pass | Adding `needs-triage` to #2 gave `issue.labeled` with `added: ["needs-triage"]`; the automation filtered to that label ran once. No notice for `issue.labeled`, as at the baseline. The poll 4 s after the change got a list without it; the cursor did not move past it (CDEN-69 fix), and the next poll gave the event. |
| 4 | `issue.commented` and `authors` filter | pass (D1) | pass | Isolated human comment on #4: `issue.commented` with the comment filled (`fromCodeden: false`); the automation filtered to that author ran, the one filtered to another author did not. No notice for `issue.commented`, as at the baseline. D1 did not occur. |
| 5 | `issue.updated` | pass | pass | Title edit on #2 gave `issue.updated` with `changes: ["title"]`; closing #5 (by `triage_issue`) gave `changes: ["state"]`. |
| 6 | No triggering on CodeDen's own comments | pass (D2) | pass | `comment_on_issue` (PM) alone on #2: `issue.commented` with `fromCodeden: true`, author equal to the `authors` filter, and no automation run. The comment was filled (no `comments: []`, D2 is fixed). |
| 7 | PM tools `list_issues` / `get_issue` / `triage_issue` / `create_issue` | pass | pass | Listed 4 issues, read #3, created #5 with a label, triaged #3 ready, #4 needs_info, #5 out_of_scope with `close` (closed as not planned, label added). Issue payloads also carry `tracker: "github"` and `key: "#N"` (additive). |
| 8 | `comment_on_issue` | pass | pass | Posted on #1 and #2 with the hidden `<!-- codeden -->` marker; the result reads "Commented on #N: …" as before. |
| 9 | Issue-triage automation | pass | pass | Runs started on `issue.opened` (#3, #4, #5) and messaged the PM; each completed on `report_triage`. `ready` (#3) became the "Should I take this on?" inbox decision; accepting it started a session for #3. |
| 10 | Session from an issue; PR body `Fixes #N`; linked; "Resolved by" after merge | pass | pass | Session for #3 on branch `codeden/3-…`; a commit on that branch and PR #6 with body `Fixes #3` was linked to the session on the next poll (`pr.opened`, session `pr` set). Merged through `POST /api/prs/:id/merge`: `pr.merged`, then a "Resolved by #6, merged at …" comment on #3 and #3 closed as completed. |
| 11 | `attach_evidence` on an issue | pass | pass | From the #3 session, target issue #3: file committed to the `codeden/evidence` branch and one comment with the file link, summary and collapsed test output. |
| 12 | One software-factory item end to end | partial (review step not run) | pass | Software factory on (VISION.md, $4 daily budget, auto-merge, `requireCi: false`). Writing the vision opened PR #7 (`codeden/vision`), merged first. Issue #8 (a one-line bug in a small helper) labelled `codeden-factory` → intake → classified `bug` → reproduced (failing regression test, comment on the issue) → built on the real Claude Code provider (PR #9: the fix and the test) → **reviewed** by an agent reviewer on the real Codex provider (verdict approve) → merge checks: protected_paths, size, review, tests, test_results, security pass; ci and ui_evidence not needed → merged by the factory → #8 closed as completed. This time a bug item ran, so the review step was exercised. |
| 13 | Origin change resets and re-imports | pass | pass | Renamed the test repository and pointed `origin` at the new name, then `POST /api/projects/:id/refresh`: `project.updated`, a fresh baseline import (open + recently closed lists, one GraphQL call for the PRs), one `github.synced`, `pr.updated` (`sessionId`) for the known PRs, and no `issue.*` events. |
| 14 | Local-only projects make no GitHub calls | pass | pass | A git project with no remote was added first and left for 118 s (past the 60 s idle interval) with no other project: 0 GitHub requests. Over the whole checklist (177 requests), every logged request names the test repository (156) or is `/graphql` (20) or `/user` (1); none concerns the local-only project. |

Tally: baseline 13 pass, 1 partial; PR A 14 pass, 0 partial, 0 fail, 0 not run.

**Factory issue writes (CDEN-83, CDEN-91).** On the GitHub project the factory wrote the same
kinds of things as at the baseline, through the project's tracker:

| Write | Baseline (docs item #7) | PR A (bug item #8) |
|---|---|---|
| Type label | `factory:docs` | `factory:bug` |
| Classification comment | "**CodeDen software factory**: classified as a **docs** (high confidence). …" | "**CodeDen software factory**: classified as a **bug** (high confidence). … Next: Reproduce → Create fix → Review fix → Merge." |
| Step comment | none (the docs pipeline has no reproduce step) | "**CodeDen software factory**: reproduced. …" with the failing output (bug pipeline step) |
| After merge | "Merged automatically by the CodeDen factory in #8 after every merge check passed (…)" and "Resolved by #8, merged at …" | "Merged automatically by the CodeDen factory in #9 after every merge check passed (…)" and "Resolved by #9, merged at …" |
| Issue state | closed as completed | closed as completed |

Every factory comment carries the `<!-- codeden -->` marker and came back as `issue.commented`
with `fromCodeden: true`. No hold or follow-up issue came up in this item, so those writes were
not exercised on GitHub (they are covered by the server tests of CDEN-83).

Differences from the baseline, all expected:

- D1 and D2 are fixed (CDEN-69, CDEN-70), so items 4 and 6 no longer carry a defect note.
- CodeDen's own issue writes (`comment_on_issue`, `triage_issue`) now produce their
  `issue.commented` / `issue.labeled` / `issue.updated` events right after the write, with the
  comment filled, instead of on the next poll.
- Item 12 now covers review (bug pipeline instead of the docs pipeline).

## 6. Idle GitHub requests per hour

**56 GitHub requests in 60 idle minutes** (2026-12-02 00:18:00Z to 01:18:00Z). All 56 are
`GET /repos/<owner>/<repo>/issues?state=all&sort=updated&direction=asc&per_page=100&since=…`
and all got `304 Not Modified`: **304: 56, non-304: 0**. 0 GraphQL calls, 0 other REST calls.

| | Baseline | PR A |
|---|---|---|
| Requests in the window | 55 | 56 |
| 304 / non-304 | 55 / 0 | 56 / 0 |
| Gap between polls | 65.03–65.06 s | 64.69–65.55 s (mean 65.04 s) |
| Requests other than the issue poll | 0 | 0 |

Method: the same as the baseline. It was the same server process as the checklist, with the fetch
preload. There was one GitHub-connected project (the test repository) and the local-only project.
The software factory was set back to `assisted`. The automations were event-triggered only (no
cron). The test repository had no open pull requests. Nothing touched the repository, the API or
the UI during the window.

The other gate run shared the `gh` token: a dry-run server from an earlier run of this gate. It
was stopped with SIGTERM at 2026-12-02T00:17:06Z. All its processes exited within 2 s and its port
was free. The idle hour started after that, at 00:18:00Z.

**Result: over the limit by one.** The poll interval did not change: a mean gap of 65.04 s gives
about 55.4 polls per hour, the same as the baseline. A 65 s cycle fits 55 or 56 polls into a
60-minute window, depending on where the first poll falls. Here the first poll in the window came
2.6 s after its start (00:18:02.6Z) and the last at 01:17:39.8Z. On a strict reading the AC (≤ 55)
fails. Filed as CDEN-93 (blocks CDEN-22), for a decision. Nothing was changed.

**Decision (CDEN-93).** Marty chose to read the AC as a rate. It passes when every idle request
is a `304` poll and the mean gap between polls is at least 65 s. This
run meets it: 56 of 56 requests are `304` polls, with a mean gap of 65.04 s. So it passes.

## 7. Test diff audit

`git diff caebbedd..5c068dd6 -- '*.test.ts' '*.test.mjs'`: 17 pre-existing test files changed
(+212 / −14 lines); the other 10 test files in the diff are new. No test file was deleted or
renamed. No assertion was removed or weakened. The commits after the dry run (CDEN-83, CDEN-91)
change only tests that PR A added (`test-tracker-e2e`, `tracker-contract`, `tracker-registry`)
and add `factory-comment-trust-tracker`; they edit no pre-existing test.

Pre-existing tests edited beyond a mechanical rename:

| File | Change | Reason |
|---|---|---|
| `apps/server/test/github-notices.test.ts` | "GithubServicePort backs the PM issue tools with GithubService" became "TrackerIssuesPort backs the PM issue tools with the project's tracker": the port is now built from a `TrackerRegistry` holding a `GithubIssuesTracker`. Same assertions, plus one (`comment` returns key `#1`). | CDEN-15: `GithubPort` became `IssuesPort` (FR-S9) |
| `apps/server/test/github-tools.test.ts` | `pullRequestBody("Closes #4", 4, …)` now takes `{ ref: { number: 4, key: "#4" }, tracker }` instead of the number. Same assertion; a new test for another tracker's closing line. | CDEN-17: the closing line comes from the project's tracker |
| `apps/server/test/project-redetect.test.ts`, `project-redetect-flow.test.ts` | `kind: "local"` assertions extended with `tracker: null` (and `tracker: { kind: "github" }` for GitHub projects); a new case keeps an existing tracker. Stronger, not weaker. | CDEN-72: a project's tracker follows re-detection |

Mechanical or additive only (listed for completeness):

- Fixture objects gained the new required fields `tracker` / `key` / `tracker: { kind: "github" }`
  / `tracker: null`: `automations-scheduler`, `automations-triage`, `orchestration-digest`,
  `pm-untrusted-issues`, `restart-recovery`, `automations-units` (one fixture) (CDEN-10 contracts).
- Renames: `GithubFactoryPort` → `GithubFactoryCodeHost` in `factory-diff-key` and
  `github-routes` (CDEN-16, FR-S9). `trackers: new TrackerRegistry()` added to service setup in
  `automations-file-edits` and `automations-last-run` (CDEN-17).
- New test cases inside existing files: `github-sync` (4 cases, CDEN-69 / CDEN-70),
  `automations-units` (legacy `requiresGithub` template, CDEN-86), contracts `automations-api`
  (2 cases, CDEN-17) and `github` (`tracker.synced` round-trip, CDEN-14).

## 8. Verdict per acceptance criterion

| AC | Verdict |
|---|---|
| `pnpm test`, `test:slow`, `typecheck`, `lint`, `build`, `desktop:build` green | pass with one known exception: `test:slow` fails only on CDEN-89, which fails the same way at the baseline |
| Live GitHub test passes | pass on `40d1eb96` (CDEN-92 fixed): run 1 on `5c068dd6` failed at step 5 (commit status read right after the write), run 2 passed, run 3 on `40d1eb96` passed |
| Manual parity checklist matches the baseline | pass: 14 of 14 match or improve (item 12 now includes review; D1 and D2 are fixed) |
| Idle request count ≤ baseline | pass under the rate reading (CDEN-93 decision): 56 requests (56 × 304, 0 other) against the baseline's 55. Every request is a `304` poll and the mean gap between polls is 65.04 s, at least 65 s (baseline 65.03–65.06 s) |
| Test diff audit: no existing test edited beyond mechanical renames, exceptions listed | pass: three exceptions listed in §7, each from a seam rename with the same or stronger assertions |
| Grep check (A09) and TestTracker e2e (A11) green | pass |

## Clean-up

- The throwaway test repositories (the checklist's `parity-sandbox`, renamed for item 13, and the
  live test's sandbox) could not be deleted: the `gh` login has no `delete_repo` scope. They are
  listed by name in the CDEN-22 comment, for deletion by hand.
- The gate's server was stopped and its port released after the idle window.
- Issues filed: CDEN-92 (live test lag), CDEN-93 (idle count 56). Comment added: CDEN-89 (the
  `test:slow` runner-restart test fails in 2 of 2 runs here).
