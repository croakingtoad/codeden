---
section: fixed
---

- **The slow runner restart test no longer fails by itself.** It expected the server to record only "runner disconnected" and "runner connected" across a restart, but the server also settles the inbox item of the run the restart cut off. The test now checks what it is for: no agent or session events come back after the restart, and the runner disconnects and then connects again.
