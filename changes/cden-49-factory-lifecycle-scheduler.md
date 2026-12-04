---
section: added
---

- **The factory follows the tracker's lifecycle.** On a tracker with epics, dependencies or cycles (itsaplan), the software factory starts leaves in the lifecycle scheduler's order (priority, then parent, then age), holds back leaves that aren't eligible yet and records why on the item ("waiting on CDEN-7", "next cycle"), and wakes as soon as an issue is unblocked. GitHub projects work as before.
