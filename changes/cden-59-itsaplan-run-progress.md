---
section: added
---

- **itsaplan sees how a run CodeDen took is going.** While a session or the factory works on a run's issue, CodeDen keeps the run leased with a heartbeat on each sync and reports its progress to the run's trace: the session started, the pull request opened, and the checks once they pass or fail. When the work ends, the run gets its result: the session's summary (or the factory item's outcome) with the pull request link, or a failed result saying why. Mentions and schedule or manual runs about an issue now report the actor's answer as the result too. A run stopped in itsaplan is reported no more, and a run handed out again after its lease ran out (CodeDen was closed) goes on under its new attempt.
