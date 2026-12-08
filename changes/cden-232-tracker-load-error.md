---
section: fixed
---

- **The automation editor says when it couldn't load the project's tracker settings.** If that request fails, the editor and New automation now show "Couldn't load this project's tracker settings, so lifecycle triggers can't be checked right now." with the error and a Retry button, instead of marking a saved "When an issue changes status", "When an issue's last blocker closes" or "When an issue's last open subtask closes" trigger as not available on the project's tracker. New automation can't be saved until the settings load.
