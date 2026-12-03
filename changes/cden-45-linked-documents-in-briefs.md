---
section: added
---

- **Linked documents reach the factory's builder.** For an itsaplan project, a builder's brief now carries the Docs linked to its issue and to every issue above it (the issue's first, then its parent's, up to the top), with their titles and links, beside the vision. Up to 24,000 characters of document text go in; the document that crosses that cap is cut there, and any after it are listed by title and link only. Documents are read when the brief is built, not on every sync.
- **A feature's spec is posted as an itsaplan Doc.** When the factory analyzes a feature in an itsaplan project, its spec is posted as a Doc linked to the issue, and the issue's comment links it. A revised spec updates that Doc (itsaplan keeps the earlier versions in its history), so a later brief carries only the current spec. If posting fails, the spec goes in the comment as before. GitHub projects keep the spec in the comment.
