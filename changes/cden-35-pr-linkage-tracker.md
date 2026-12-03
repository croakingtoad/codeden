---
section: added
---

- **Merged pull requests close itsaplan issues.** In a GitHub project whose issues live in itsaplan, a merged PR now completes every issue it closes with "Fixes", "Closes" or "Resolves" (in its title, commits or description) and comments on it with a link to the PR. "Refs" and "Part of" never close an issue, GitHub's own "Fixes #N" is left alone, an issue itsaplan already completed through its own git integration is not completed again, and the comment is posted once per PR. A keyword wrapped onto the next line, or followed by a non-breaking space, still counts.
- **No GitHub issue requests for a project on another tracker.** Such a project now polls GitHub for its pull requests only, so it makes no requests for GitHub issues.
