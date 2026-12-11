---
section: fixed
---

- **A run of an archived project now waits on purpose, and says so.** When the only project mapping an itsaplan agent is archived, its open and worked-on runs are held as they are, neither reported nor given up, and the server log says once per run that it is held. Unarchiving the project picks each run up where it stopped: a waiting run is dispatched, a worked-on one reported again, or reported lost if its work is gone.
