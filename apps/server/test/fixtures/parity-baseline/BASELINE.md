# Parity baseline (before the tracker seam)

Recorded 2026-12-01 for CDEN-9. The tracker-seam work (PR A) is compared against these results.

## 1. Baseline commit

`caebbedd98b342c9babdb7872c24ba9a945eb7b3` (`chore(release): 0.7.12`, v0.7.12). At the time of
the run this was both `leonvanzyl/codeden` main and `croakingtoad/codeden` main
(`git ls-remote origin refs/heads/main`), and the seam branch starts from it.

## How it was run

- CodeDen from this checkout at the baseline commit, unchanged: `apps/server/src/dev.ts`
  (Fake provider on) with an isolated `CODEDEN_HOME` and its own port, `127.0.0.1` only.
- GitHub token: the `gh` CLI login (CodeDen's normal token source).
- Test repo: a throwaway private repository (named `parity-sandbox` in the fixture; logins,
  repository names and local paths are replaced there).
- HTTP API calls with the install token stood in for the UI clicks.
- Agent tools (`list_issues`, `get_issue`, `triage_issue`, `create_issue`, `comment_on_issue`,
  `report_triage`, `attach_evidence`) were called over CodeDen's real `/mcp` endpoint by a small
  scripted MCP client, with a per-session token minted into `mcp_tokens` exactly as
  `McpTokenStore.mint` does, for the real PM session and the real issue session. The PM and the
  issue session themselves ran on the Fake provider, so the decisions were scripted, not a model's.
- The software-factory item ran its builder on the real Claude Code provider (`builderProvider:
  auto` picked it).
- GitHub requests were counted by a Node preload that wraps `globalThis.fetch` (which Octokit uses)
  and appends one JSON line per request to `api.github.com`: time, method, path and query, status.
  No headers or bodies. CodeDen's GitHub client has no request log of its own at this commit, so
  the preload stands in for one without changing product code.

## Event-log fixture

`event-log.json` (next to this file): the events of the test project, in log order — its
`project.created`/`project.updated`, both `github.synced` imports, `issue.opened` / `issue.labeled`
/ `issue.commented` / `issue.updated`, `pr.opened` / `pr.updated` / `pr.merged`, and the
`session.created` of every session started from an issue (including the one whose PR #6 with
`Fixes #3` was merged and closed #3, and the factory item's session for #7 / PR #8).

## 3. Idle GitHub requests per hour

**55 GitHub requests in 60 idle minutes** (2026-12-01 16:54:56Z to 17:54:56Z), all of them
`GET /repos/<owner>/<repo>/issues?state=all&sort=updated&direction=asc&per_page=100&since=…`
answered `304 Not Modified` (conditional on the stored ETag, so none counted against the rate
limit). 0 GraphQL calls, 0 other REST calls.

Method: the same server process as the checklist, with the fetch preload above logging every
request to `api.github.com`. The server ran with one GitHub-connected project (the test
repository) plus the local-only project. Before the window, the software factory was set back to
`assisted`, the extra automations were left as they were (event-triggered only, no cron), and
the test repository had no open pull requests, so the 60 s idle poll interval applied (not the
15 s one for open PRs). Nothing touched the repository, the API or the UI during the window. The
count is the number of log lines whose time falls inside the 60 minutes. The polls were 65.0 s
apart (min 65.03 s, max 65.06 s): the 60 s interval plus the 5 s scheduler tick, so about 55 per
hour rather than 60.

## 4. Manual parity checklist

| # | Item | Result | Notes |
|---|---|---|---|
| 1 | First import is silent | pass | Two issues existed before the project was added. The import made 2 REST calls (open issues, issues closed in the last 30 days) and appended one `github.synced`; no `issue.*` events, no notices, no automation runs. |
| 2 | `issue.opened` events, notices, automations, `labels` filter | pass | #3 (label `parity-bug`) and #4 (no label) each gave `issue.opened` and an `issue.opened` notice to the PM. An automation on `issue.opened` filtered to `labels: [parity-bug]` ran for #3 and not for #4. The issue-triage automation ran for both. |
| 3 | `issue.labeled` and `labels` filter | pass | Adding `needs-triage` to #2 gave `issue.labeled` with `added: ["needs-triage"]`; the automation filtered to that label ran once. No notice for `issue.labeled` (none is sent at this commit). |
| 4 | `issue.commented` and `authors` filter | pass (see defect D1) | Isolated human comment on #4: `issue.commented` with the comment filled (`fromCodeden: false`); the automation filtered to that author ran, one filtered to another author did not. The first comment test, on #1, was not seen on time (D1). No notice for `issue.commented` at this commit. |
| 5 | `issue.updated` | pass | Title edit on #2 gave `issue.updated` with `changes: ["title"]`; closing #5 gave `changes: ["state"]`. No notice or automation event exists for it at this commit. |
| 6 | No triggering on CodeDen's own comments | pass (see defect D2) | `comment_on_issue` (PM) alone on #2: `issue.commented` with `fromCodeden: true`, author equal to the `authors` filter, and no automation run. |
| 7 | PM tools `list_issues` / `get_issue` / `triage_issue` / `create_issue` | pass | Listed 4 issues, read #3, triaged #3 ready, #4 needs_info, #5 out_of_scope with `close` (closed as not planned, label added), created #5 with a label. |
| 8 | `comment_on_issue` | pass | Posted on #1 and #2 with the hidden `<!-- codeden -->` marker. |
| 9 | Issue-triage automation | pass | Runs started on `issue.opened` (#3, #4, #5) and messaged the PM; each completed on `report_triage`. `ready` (#3) became the "Should I take this on?" inbox decision; accepting it started a session for #3. |
| 10 | Session from an issue; PR body `Fixes #N`; linked; "Resolved by" after merge | pass | Session for #3 on branch `codeden/3-…`; a commit on that branch and PR #6 with body `Fixes #3` was linked to the session on the next poll (`pr.opened`, session `pr` set). Merged through `POST /api/prs/:id/merge`: `pr.merged`, then a "Resolved by #6, merged at …" comment on #3 and #3 closed as completed. |
| 11 | `attach_evidence` on an issue | pass | From the #3 session, target issue #3: file committed to the `codeden/evidence` branch and one comment with the file link, summary and collapsed test output. |
| 12 | One software-factory item end to end | partial (review step not run) | Software factory on (VISION.md added, $1 daily budget, auto-merge, `requireCi: false`). Issue #7 labelled `codeden-factory` → intake → classified `docs` (comment on the issue) → built on the real Claude Code provider (PR #8) → merge checks 5 pass, 3 skipped (ci, review, ui_evidence); the docs pipeline skips the agent review (checks.ts:222-224) → merged by the factory → "Resolved by #8" and #7 closed as completed. The docs pipeline has no review step, so review was not exercised; a bug/feature item needs several more real model turns and the run kept to the $1 budget (this item cost $0.90 API-equivalent). |
| 13 | Origin change resets and re-imports | pass | Renamed the test repository and pointed `origin` at the new name, then `POST /api/projects/:id/refresh`: `project.updated`, a fresh baseline import (open + recently closed lists, one GraphQL call for the PRs), one `github.synced`, and no `issue.*` events for the already-known issues. |
| 14 | Local-only projects make no GitHub calls | pass | A git project with no remote was added first and left for 107 s (past the 60 s idle interval) with no other project: 0 GitHub requests. Over the whole run, every logged request names the test repository or is `/graphql` or `/user` (one call, the viewer's login for the trust check); none concerns the local-only project. |

Tally: 13 pass, 1 partial, 0 fail, 0 not run.

## Observed defects at the baseline

- **D1 — a lagging issue list can make the sync skip a change** (CDEN-69). The comment on #1
  (`updated_at` 16:39:02Z) was not in the 16:39:07Z poll's list, which did return #2 updated at
  16:39:03Z; the `since` cursor moved to 16:39:03Z and later polls never returned #1. Its
  `issue.commented` appeared only after #1 changed again about five minutes later.
- **D2 — `issue.commented` with an empty `comments` list after CodeDen wrote to the issue**
  (CDEN-70). After `triage_issue` commented on #3 and #4, the next poll's `issue.commented` events
  carried `comments: []`, so a human comment posted just before would be dropped as well.
