---
section: fixed
---

- **An issue deleted in itsaplan no longer stays open in CodeDen.** The itsaplan sync now notices a deleted issue, when its own read answers "not found" after it changed and, at most every 15 minutes while the board changes, by checking the open issues against a full listing, and shows it closed (not planned), so the software factory and the PM stop picking it up. A server error, a timeout or a rate limit never closes an issue.
