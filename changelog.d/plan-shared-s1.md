---
section: Changed
---
- Many processes can read and edit one plan at the same time. Readers no longer take the lock, an edit with `set` loads only its node, and commands wait up to 45 seconds for a busy plan. `--if-node` and `--if-graph` refuse an edit (exit code 5) when a node or the graph changed since it was read, and answer with the present state.
- **Stricter:** `set --check`, `set --uncheck`, `set <ID> notes <text>`, `accept --met`, `accept --unmet` and `split --part` need `--if-node <revision>`, because item numbers and notes may have changed since they were read. `show` prints the revision.
- A process killed in the middle of a change to several files no longer damages the plan: the next command undoes or finishes that change, or stops with exit code 8 if a file was edited since. `repair` shows the state.
- `sync` also finds a revert that names a repository by a former name known only from the plan's aliases.
