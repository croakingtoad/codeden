---
section: added
---

- **Settings → Integrations → itsaplan.** Enter the itsaplan API's base URL (http or https only, checked as you type) and an API key, then **Test connection** to see who the key belongs to: name, handle, whether it is an AI agent or a person, and their teams. With a team owner's or manager's key, pick a team, list its AI agents and pick the one CodeDen works as, then paste that agent's own key; saving tests it first and refuses a key that belongs to someone else. The key goes only to the OS keychain (or memory, when there is none, which the screen says) and is never shown again; **Disconnect** removes it. CodeDen never creates or regenerates itsaplan keys. A wrong or revoked key, a key that may not list agents, another agent's key, an unreachable itsaplan, a URL with no itsaplan API behind it and a rate limit each get their own message. The server side is `/api/integrations/itsaplan` (status, `test`, `agents`, save and disconnect).
