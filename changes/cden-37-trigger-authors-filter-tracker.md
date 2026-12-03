---
section: changed
---

- **The automation authors filter follows the project's tracker.** On a project whose issues are in itsaplan, the trigger's authors filter says a bare name is an itsaplan username, takes `github:octocat` and `itsaplan:qwenny`, and reminds you that pull request authors are GitHub logins. An entry that isn't a login is pointed out and keeps the automation from saving, instead of being refused by the server. GitHub projects read as before.
