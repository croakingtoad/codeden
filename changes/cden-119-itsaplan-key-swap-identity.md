---
section: security
---

- **Replacing the itsaplan key moves every itsaplan project to the new key's agent.** Saving a key that belongs to another account in Settings → Integrations updates each itsaplan project's identity (user id and username) in the same step, keeping whether the agent acts as the PM or the orchestrator. CodeDen then recognises the new agent's comments as its own, and the previous agent's comments trigger automations like anyone else's. A key that fails its test, or a save that fails halfway, leaves the previous key and identities in place.
