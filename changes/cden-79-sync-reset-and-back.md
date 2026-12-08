---
section: fixed
---

- **A sync notices a reset even when the source changes back.** Pointing a project at another repository or issue source and back again while a sync was running no longer lets that sync save its old cursor or add its issues and pull requests: the next sync imports the project from scratch, as it does after any other source change.
