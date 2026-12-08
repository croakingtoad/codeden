---
section: added
---

- **The factory follows the tracker's lifecycle.** On a tracker with epics, dependencies or cycles (itsaplan), the software factory starts leaves in the lifecycle scheduler's order (priority, then parent, then age), holds back leaves that aren't eligible yet, and wakes as soon as an issue is unblocked. A held item says why ("waiting on CDEN-7", "next cycle") on its Factory board card, in the factory panel's pipeline and on its item page, instead of waiting for a free agent. GitHub projects work as before.
