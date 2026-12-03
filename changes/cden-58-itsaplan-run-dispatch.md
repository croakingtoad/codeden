---
section: added
---

- **itsaplan runs reach the right actor.** A run CodeDen claims for the mapped itsaplan agent is now handed over by what started it: a delegated or status-triggered issue gets a session (or the factory queue, when the project runs one) and moves to started; a mention goes to the PM to answer in a comment; a schedule or manual run goes to the PM as a request, and with no issue attached its answer becomes the run's result. A delegated epic gets a reply that CodeDen can't decompose epics yet. A run for an itsaplan project no CodeDen project is mapped to is finished at once as failed, saying so. Settings → Integrations → itsaplan picks where runs with no issue go when the agent serves several projects (the orchestrator by default). Each run is handed over once: when a later step fails (moving the issue, reporting the result), only that step is tried again, also after a restart.
