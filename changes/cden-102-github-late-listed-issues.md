---
section: fixed
---

- **A GitHub issue that GitHub lists late is no longer missed for good.** When GitHub's issue listing returned a new issue only after newer changes had already been read (as during a GitHub Issues incident), CodeDen never saw it until someone edited it: no "issue opened", no triage. CodeDen now checks the repository's open issues every 15 polls (about every 15 minutes) and picks up any it lacks as newly opened, once.
