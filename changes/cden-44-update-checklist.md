---
section: added
---

- **Agents tick an itsaplan issue's acceptance criteria.** A new `update_checklist` tool lists an issue's checklist items and ticks or unticks them. It is offered only in projects whose tracker has checklists (itsaplan), not on GitHub Issues. Agents are told to tick the items their work satisfies before they finish; a merge that still finds open items leaves the issue in progress with a comment and an inbox item, as before.
