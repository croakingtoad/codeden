---
section: added
---

- **An itsaplan project maps the connected itsaplan agent to the project's PM (the default) or the orchestrator,** set with `actsAs` on `PUT /api/projects/:id/tracker`; one agent can serve several projects. Everything CodeDen writes to itsaplan goes out with the saved agent key, so that agent is the author, and its comments carry CodeDen's hidden marker. CodeDen now recognises its own itsaplan comments by the agent's user id (never by a display name), with the marker as a second check, so automations no longer fire on what CodeDen itself wrote while people's comments still trigger them.
