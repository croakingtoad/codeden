---
section: added
---

- **Projects can choose their issue tracker: GitHub Issues, itsaplan or none.** For itsaplan, the project picks a project key from the ones the connected account can see, plus options (create or skip missing labels, type-mapping overrides, work ahead of phase, advance phases automatically). When several itsaplan teams use the same project key, the project is picked by its team-qualified ref (`team.KEY`) so issues never come from the wrong team's project. Changing the tracker or the itsaplan project key re-imports the project's issues after a confirmation; other options save at once. Local projects without a GitHub remote can take their issues from itsaplan. A tracker that is set but can't be used (no adapter, itsaplan not connected, or a URL that isn't the connected one) is reported as such instead of looking like an empty project. When the itsaplan URL in Settings → Integrations changes, every itsaplan project moves to it and re-imports its issues.
