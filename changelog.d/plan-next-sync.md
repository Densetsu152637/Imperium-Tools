---
section: Added
---
- The plan tool follows work on GitHub. `sync` compares the plan with pull requests as a dry run, shows progress, goes on where a cut-off run stopped, and `sync --apply` records matches and moves nodes up to `in review`. `complete` confirms a node's pull requests, after which merged work lets dependents start. `accept` records which checks were met and is the normal way to `done`. Facts from GitHub alone never unlock or finish a node.
- `set <ID> status done` now needs `--force --note <why>` while the node has unticked checks.
