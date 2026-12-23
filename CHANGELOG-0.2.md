# Changelog 0.2

### 0.2.2

#### Added

- **A node can depend on a node of another repository's plan.** `external add` declares that plan by repository, folder and branch, `dep add <ID> <name>:<node ID>` depends on one of its nodes, and `external link` or `external refresh` lets this machine read it. `ready` applies the same rule as for a local dependency and says "unknown", never "ready", when the other plan cannot be read. `check` reports missing nodes, aliases and cycles across plans; `show`, `list`, `render` and `view` name the other node.
- A plan without other plans behaves as before. A copy of 0.2.1 or earlier cannot read a plan that uses such a dependency, so update every copy first.

### 0.2.0

Several people and agents can now work from one plan at once. The everyday flow (claim, update, hand in, publish) is in the [README](README.md#everyday-flow-with-several-agents).

#### Coming from 0.1.0

- Your plan needs no conversion and no command: the plan format is unchanged, and the new parts are optional. Update the plugin and carry on.
- Change any script or habit that does one of these: `set <ID> status done` on a node with unticked checks now needs `--force --note <why>` (the normal way is `accept`); `set --check`, `set --uncheck`, `set <ID> notes <text>` and `split --part` now need `--if-node <revision>`, which `show` prints.
- Release 0.1.0 knows nothing of roles, claims or history. Update every copy that uses a plan before you run `live init` on it: a 0.1.0 copy still edits a live plan, unchecked and unrecorded.

#### Added

- **One live plan for all worktrees and hosts.** `live init` creates it and `--plan @<name>` finds it from every folder. An edit of a branch's own copy is refused.
- **Claims.** `claim take` gives a node to one worktree. The agent there reports with `update`, which needs no plan path or node ID and changes only that node, and hands in with `claim end`. The coordinating session does the rest, and `history` shows who changed what.
- **Publishing.** `publish` brings the live plan back into its branch as one commit and one pull request. It never forces a push, merges nothing, and stops without a change when a node was changed on both sides.
- **Following work on GitHub.** `sync` shows what GitHub says about the plan's nodes, `sync --apply` records matching pull requests and moves nodes up to `in review`, `complete` confirms a node's pull requests so that merged work lets dependents start, and `accept` records which checks were met. GitHub alone never unlocks or finishes a node.
- `history --verify` names plan files that were changed without the tool, and `live adopt --dry-run` compares another copy with the live plan.

#### Changed

- Many processes can read and edit one plan at the same time. An edit can be refused if what you read has changed since (`--if-node`, `--if-graph`, exit code 5), and a busy plan is waited for up to 45 seconds.
- A command that is killed halfway through a change to several files no longer damages the plan: the next command undoes or finishes the change. If a file was edited since, it stops and `repair` shows the state.

#### Limits

- Roles prevent mistakes, not intent: nothing stops an agent from claiming to be the coordinating session or from editing the plan files directly.
- Keep a live plan on a local disk, not on a network drive or a synced folder.

### 0.2.1

`publish` no longer changes your live plan by itself. If somebody else changed the plan on the target branch, it asks you first.

#### Changed

- **It asks about changes made by others.** `publish` lists them node by node and field by field, reverts included, and stops. Answer with `--take main` (take their version) or `--take live` (keep yours, which the next pull request writes over theirs), and add the `--digest` that the list printed. To answer for single nodes, write `--take main=<ID,...>` or `--take live=<ID,...>`. It asks about harmless changes too.
- **`--take base=` is gone.** It is now `--take main=`. Change any script that uses it.
- Abandoned pull requests no longer pile up records in your repository.

#### Fixed

- An edit that you had discarded could come back into the live plan after an older pull request was reopened.
- After a forced push, or in a shallow clone, `publish` could say that a node was changed on both sides when it was not.
- `update` suggests `claim renew` only when the refused command had `--evidence`.

#### Coming from 0.2.0

- Your plan needs no conversion. Update every copy that runs `publish`: 0.2.0 still takes changes in by itself.

#### Known limit

- A merge pushed straight to the target branch, without a pull request, that keeps the pusher's side and drops an already published change is not noticed: the next `publish` writes your version again without asking ([#30](https://github.com/Densetsu152637/Imperium-Tools/issues/30)).
