---
section: fixed
---

- **One malformed itsaplan Doc no longer drops every document from a brief.** CodeDen now checks each itsaplan document response it reads for a brief. A Doc (or an issue's list of linked Docs) that comes back in an unexpected shape is skipped with a warning naming it, and the other linked Docs still reach the builder.
