---
section: fixed
---

- **The GitHub sync no longer misses an issue GitHub lists late.** Each poll now looks back two minutes before its cursor, so a change that GitHub's issue list returned after newer ones is still picked up, and an issue returned again unchanged makes no duplicate event.
