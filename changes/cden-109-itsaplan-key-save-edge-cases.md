---
section: security
---

- **Saving the itsaplan key is all or nothing.** Saves and disconnects in Settings → Integrations run one at a time, so itsaplan projects hold their requests until the last one is done and the key and URL saved always belong together. A save that fails halfway puts the previous key and URL back. The connected URL matches a project's URL regardless of host case, an explicit default port or trailing slashes, and still never matches another host. `/api/secrets/itsaplan.token` no longer changes the key: use `/api/integrations/itsaplan`, which tests it first.
