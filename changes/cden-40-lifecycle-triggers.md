---
section: added
---

- **Automations can react to an issue's lifecycle.** For itsaplan projects, three new triggers fire when an issue changes status, when the last issue blocking it closes, and when its last open subtask closes. Each fires once per change, also when the change came from the blocker or subtask rather than the issue itself. GitHub projects are unchanged: their automations don't offer these triggers, and an automation that runs in all projects notes that they fire only in projects whose tracker supports them.
