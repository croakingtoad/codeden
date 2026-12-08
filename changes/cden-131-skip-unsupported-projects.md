---
section: fixed
---

- **Automations for all projects skip projects their template can't run.** An automation made from a template that needs a code host (such as Stale PR follow-up) or an issue tracker (such as Issue triage) and set to run in all projects no longer starts sessions in projects without one. The run is recorded as skipped with the reason "Project lacks what the template needs" (`unsupported_project`). Such a skipped run doesn't wake the PM.
