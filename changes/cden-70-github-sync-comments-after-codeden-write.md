---
section: fixed
---

- **Comments on an issue CodeDen just wrote to are no longer dropped.** When CodeDen triages, labels or comments on an issue, the comments that landed since the last sync are read at that moment, so a person's comment posted just before still reaches `issue.commented` automations, and an `issue.commented` event never arrives with an empty comment list.
