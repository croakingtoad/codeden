---
section: added
---

- **The software factory reports by epic and by cycle.** On a tracker project whose issues have parents or cycles, each factory work item carries its parent's key (its epic) and its cycle, the factory scorecard takes `groupBy=epic` or `groupBy=cycle` to show done/total, pull requests merged, spend and blocked items for each epic or cycle, and the daily digest adds the same lines under "By epic" and "By cycle". GitHub projects are unchanged.
- **The Factory view's board splits into swimlanes by epic or by cycle.** A Swimlanes toggle (None, Epic, Cycle) above the pipeline shows one row per epic or cycle, plus one for the work without one, and is remembered per browser; it offers only what the project's work has, so GitHub projects see the board as before. Cards show their parent issue's key, and the scorecard adds a table of done/total, pull requests merged, spend and blocked items by epic or cycle.
