---
section: security
---

- **Trusted authors name their tracker.** The factory's trusted authors take `github:octocat` or `itsaplan:qwenny`; a bare name is a GitHub login, so saved lists keep working. A name is trusted only on its own tracker: the GitHub user `alice` doesn't vouch for the itsaplan user `alice`, or the other way round. Factory intake, issue triage and comment checks follow the project's tracker; pull request reviews still trust GitHub logins only. An automation's authors filter takes the same form, and a bare name there is a login on the project's tracker.
