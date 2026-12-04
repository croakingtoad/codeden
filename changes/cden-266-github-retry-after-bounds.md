---
section: fixed
---

- **A GitHub rate limit waits a bounded time.** A `retry-after` from GitHub (or a GitHub Enterprise server or proxy in front of it) is now held to between 1 second and 15 minutes, so an extreme value no longer pauses GitHub work for hours. A value that isn't a usable number, such as "Infinity" or a negative one, waits for the primary limit's reset or a minute instead of surfacing as a generic GitHub error.
