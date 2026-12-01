---
section: changed
---

- **Automation files say what they need.** `requiresGithub` in an automation's frontmatter is now two flags: `requiresCodeHost` (a GitHub project, for PRs and checks) and `requiresTracker` (a project with an issue tracker). Files that still say `requiresGithub: true` keep working and need both.
