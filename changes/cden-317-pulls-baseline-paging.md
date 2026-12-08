---
section: fixed
---

- **A pull request closed during the first import no longer hides another one.** On a GitHub project whose issues live in another tracker, the first import read open pull requests page by page; one closed while the pages were read pushed another open pull request out of the import until it was updated again. CodeDen now reads the open pull requests a second time when there is more than one page and picks up any it missed.
