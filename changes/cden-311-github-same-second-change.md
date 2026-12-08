---
section: fixed
---

- **A GitHub issue closed in the same second as CodeDen's own write is no longer missed.** GitHub gives an issue's update time in whole seconds, so a close (or any other change) landing in the same second as the row CodeDen stored kept its time and the sync dropped it, leaving the issue open for the factory and the PM. The sync now compares every listed issue by its content, and an unchanged issue still reports nothing.
