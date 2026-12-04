---
section: added
---

- **The PM suggests what to work on next in itsaplan projects.** A shared lifecycle scheduler decides which leaf issues are eligible: open and not in the backlog, every blocker closed, in the current cycle (or none, or any with *Work ahead of phase*), and no canceled parent. It orders them by priority, then the parent's place, then age. `list_issues` marks each leaf with its verdict and the reason it waits ("waiting on CDEN-7", "next cycle (Cycle 2)"), and the new `next_work` tool lists the eligible leaves in order. This works in every mode, including Assisted. The PM is prompted when a leaf is unblocked. When every leaf of the active cycle is closed, a phase summary goes to the PM's digest and the inbox, with the merged PRs, follow-ups and spend. With *Advance phases automatically*, the next cycle's leaves become eligible. GitHub projects are unchanged.
