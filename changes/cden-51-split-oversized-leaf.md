---
section: added
---

- **The factory splits a leaf that is too big instead of failing it.** On an itsaplan project, a factory change over the size limit no longer just fails: the project manager proposes splitting the issue into smaller subtasks, approved like any breakdown (in the inbox, or by a dark factory itself as a recorded decision). Once approved, the subtasks are created under the original issue, which becomes an epic in progress, each with the original's links; the original's session is stopped, its factory item shows as "Split into subtasks", its pull request is closed and its branch kept for reference. The factory then builds the subtasks. GitHub Issues projects keep the size failure as before.
