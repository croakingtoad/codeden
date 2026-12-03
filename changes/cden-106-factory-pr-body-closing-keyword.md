---
section: fixed
---

- **The factory sees "Fixes CDEN-12" in a PR body.** For an itsaplan project, a failed factory item whose issue was closed by a merged PR that names the issue only in its description now settles as merged, resolved by that PR, instead of rejected. "Refs" and "Part of" still don't close an issue. PRs merged before this version are read as before.
