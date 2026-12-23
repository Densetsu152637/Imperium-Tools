---
section: Changed
---
- `merge-train` merges only when a gate is named with `--require`, or with `--any-check`; a failed query for workflow runs stops it, and `--retire` also works after a normal run. `retire --sweep` removes only worktrees shown as merged unless `--include-unmerged` is given, and `retire` reports a folder Git left behind as `leftBehind`.
