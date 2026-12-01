# itsaplan API fixtures

Request/response samples of the itsaplan REST API that the itsaplan adapter needs, for the fake
itsaplan server (CDEN-29). Captured for CDEN-24 on 2026-12-01.

Each file holds `endpoint`, `source`, `request`, `response` and `notes`. `source` says how the
sample was made:

- **live GET**: called against a local itsaplan instance with an agent key, then sanitised
  (keys, tokens, emails and human names are placeholders; long text bodies are shortened).
- **derived from code**: built from the route and schema source, with file:line. Write and claim
  endpoints were never called live, so no real run or chat message was claimed.

All requests authenticate with the `x-api-key: <key>` header. `Authorization: Bearer` is not
accepted on REST routes (it answers `{"authenticated":false}`).

| Endpoint | Method | File | Source | Notes |
|---|---|---|---|---|
| `/me` | GET | `me.json` | live | Current user; `user.isAgent`, `username` |
| `/projects/:projectKey` | GET | `project.json` | live | Columns (with `stateType`), labels, label groups, assignees, `project.id`, `project.teamId`. No separate column or label list endpoint |
| `/projects/:projectKey/issues` | GET | `issues-list.json` | live | `updatedFrom` inclusive (`issues/service.ts:518`), limit default 50 / max 500, no cursor |
| `/projects/:projectKey/issues/:sequenceNumber` | GET | `issue-by-number.json` | live | Resolves `CDEN-24` to the issue |
| `/issues/:issueId` | GET | `issue-detail.json` | live | Links, parent, ancestors, subtasks, checklists |
| `/issues/:issueId/checklists` | GET | `issue-checklists.json` | live (other project) | |
| `/issues/:issueId/feed?filter=comments` | GET | `issue-feed-comments.json` | live (other project) | Activity feed; keyset `cursor`/`nextCursor` |
| `/sync/rev?scopes=` | GET | `sync-rev.json` | live | `board:<projectId>`, `documents:<projectId>`, `issue:<id>`; max 20 scopes |
| `/projects/:projectKey/cycles` | GET | `cycles.json` | live (empty) + code | `itemShape` from `cycles/model.ts:22` |
| `/teams/:teamId/ai-agents` | GET | `ai-agents.json` | live | Agent list (trimmed to 2) |
| `/projects/:projectKey/documents/for-issue/:issueId` | GET | `documents-for-issue.json` | live | Docs linked to an issue |
| `/projects/:projectKey/documents/:documentId/issues` | GET | `document-issues.json` | live | Issues linked to a doc |
| `/projects/:projectKey/labels` | POST | `label-create.json` | code | 201; 409 on a duplicate name |
| `/agent-runs/claim` | POST | `runner-claim.json` | code | `{run}` or `{run:null}`; leased |
| `/agent-runs/:runId/heartbeat` | POST | `runner-heartbeat.json` | code | `{canceled}` |
| `/agent-runs/:runId/events` | POST | `runner-events.json` | code | AG-UI events, `attempt` + `offset` |
| `/agent-runs/:runId/result` | POST | `runner-result.json` | code | 204 |
| `/agent-chats/claim` | POST | `agent-chat-claim.json` | code (`chat/index.ts:177`) | Long poll up to `claimWaitMs` (max 30 s) |
| `/agent-chats/:messageId/heartbeat` | POST | `agent-chat-heartbeat.json` | code | `{canceled}` |
| `/agent-chats/:messageId/events` | POST | `agent-chat-events.json` | code | AG-UI events, optional `sessionId` |
| `/agent-chats/:messageId/result` | POST | `agent-chat-result.json` | code | 204 |
| any (rate limit) | any | `rate-limit-429.json` | code | 1200/min per key by default, `retry-after` only |

Errors on all routes are `{ "error": string, "code"?: string }` (`shared/lib.ts:109`).
Source paths are relative to `apps/api/src/` in the itsaplan repository.
