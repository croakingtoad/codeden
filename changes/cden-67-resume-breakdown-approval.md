---
section: added
---

- **Resume a breakdown approval that stopped part way.** When the tracker fails while an approved breakdown's children are being created, the inbox card offers **Resume**: it finds the children already under the epic, creates only the missing ones and restores their waits, so none is created twice. An approval cut short by a restart resumes by itself when CodeDen starts again. The project manager's breakdown is also refused, with the project's cycles listed, when a child names a cycle the project doesn't have.
