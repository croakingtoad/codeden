---
section: fixed
---

- **Changing a project's repository or issue source mid-sync no longer keeps the old sync position.** A poll that was running when the change landed is now dropped whole, so the next sync imports the new source from scratch: pull requests come back right away and the new repository's issues are imported silently instead of being listed from the old repository's cursor.
