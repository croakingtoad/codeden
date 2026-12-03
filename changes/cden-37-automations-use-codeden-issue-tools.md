---
section: changed
---

- **Automations file issues through CodeDen, whatever the tracker.** The test coverage, UI review, security audit and dependency update templates, and sessions started from a triaged issue, now read and file issues with CodeDen's `list_issues`, `get_issue`, `create_issue` and `comment_on_issue` tools instead of `gh issue`, so they work with itsaplan too and agents never need tracker credentials. Agent sessions get those tools in projects with an issue tracker.
- **The PM names the project's issue tracker.** A PM in an itsaplan project is told it triages the project's itsaplan issues, not GitHub issues.
- **Templates a project can't run are refused.** Creating an automation from a template that needs a code host or an issue tracker the project lacks is refused, and `GET /api/automations/templates?projectId=` lists only the templates that project can run.
