---
section: Added
---
- One live plan for all worktrees and hosts: `live init` creates it, and `--plan @<name>` finds it from every folder. Edits of a branch's own copy are refused.
- Claims: `claim take` gives a node to one worktree. The agent there reports with `update`, which finds plan and node from the current folder and changes nothing else, and hands in with `claim end`. On a live plan, everything else is left to the coordinating session. `history` shows who changed what.
