# Changelog 0.4

### Unreleased

What is new for you:

- **Plans can group their work into forests.** One pair of agents builds a whole set of related tasks as one pull request. `forest group` proposes the sets, and you can change them by hand.
- You can start and hand in a whole forest at once. `ready --forests` shows which can start now, one claim covers all its tasks and can change hands with a note, and you still accept each task on its own.
- Plans without forests work as before. Update every copy of the plugin before you make the first forest.

### 0.4.0

What is new for you:

- **See what a program does to your computer.** The new `hardware-trace` tool records processor, memory, disk and graphics use of the whole machine and of the programs you choose, then writes one web page that compares them with a target you set. It works on Windows and Linux and sends nothing anywhere.
- **Agents can tick off their own work** in a plan, with proof for each point. The coordinator still has the last word.
- **A plan can live directly in your main checkout,** and its changes wait there until you commit them. Other commits do not get in the way.
- **A plan no longer offers work that cannot start yet,** if you say what each check needs first.
- **Clearer answers:** the calculator shows the corrected command when it refuses one, and code search says when a file could not be read.
- **New licence: AGPL + No AI.** Anyone who distributes a modified version, or runs one as a network service, must share its source. Versions up to 0.3.0 keep MIT + No AI.

#### Coming from 0.3.0

- Existing plans work as before; nothing has to be converted.
- Update every copy of the plugin before you use either of two new options: declared inputs for checks (`migrate` to plan format 2) and a live plan in the primary checkout. Older copies refuse a format 2 plan.
- `hardware-trace` needs Python 3.12 or newer. It installs nothing. Recordings show when and how your computer was used, so keep them private.

#### Added

- `hardware-trace`, a new skill and tool: `capture` records the machine and up to 16 selected processes for a fixed time, and `report` writes a standalone offline HTML page. NVIDIA readings are included where the driver offers them. A recording is kept even if the tool's helper process does not end; its PID is then shown. [Its README](plugins/imperium-tools/tools/hw_trace/README.md). ([#61](https://github.com/Densetsu152637/Imperium-Tools/pull/61))
- `plan`: `update --check` lets the holder of a claim tick off items of the claimed node, with evidence for each and the node's current revision. Final acceptance stays with the coordinator. ([#58](https://github.com/Densetsu152637/Imperium-Tools/pull/58))
- `plan`: `live register-primary` moves a registered live plan into the primary checkout on `main` and keeps its claims and history. `publish` then stays off for that plan. [Guide](plugins/imperium-tools/tools/plan/primary.md). ([#59](https://github.com/Densetsu152637/Imperium-Tools/pull/59))
- `plan`: edits of such a plan form a checked batch that the coordinator commits, apart from unrelated staged and unstaged work. The batch follows other commits and merges on `main`. If `main` and the batch disagree, `repair --as root --keep-current` adopts the current files, keeps the recovery copies and warns about newer versions on `main`. [Guide](docs/primary-roadmap-commits.md). ([#60](https://github.com/Densetsu152637/Imperium-Tools/pull/60))
- `plan`: a check can declare the nodes or artifact versions it needs (`--requires`, after `migrate`). `check --strict` and `ready` then agree about missing inputs and cycles, gates included. `replace-check`, `gate set` and `group set` correct an unticked check, a gate title or a group goal, guarded by the old text and a revision. ([#50](https://github.com/Densetsu152637/Imperium-Tools/pull/50), [#46](https://github.com/Densetsu152637/Imperium-Tools/issues/46))
- `publish-check`: `--base <branch>` checks the first push of a branch against a release or integration branch, so that inherited changes are not counted as yours. ([#55](https://github.com/Densetsu152637/Imperium-Tools/pull/55))

#### Changed

- The licence is now the [AGPL + No AI License](LICENSE): AGPL-3.0 only, with the No AI terms taking precedence. Copies already published keep the licence they were released under. ([#62](https://github.com/Densetsu152637/Imperium-Tools/pull/62))

#### Fixed

- `imperium-cas`: a refused direct call names the word that is wrong and shows the corrected line, and `functions` shows a complete example for each calculation. ([#45](https://github.com/Densetsu152637/Imperium-Tools/issues/45))
- `code-search` follows renamed Cargo workspace dependencies and Rust `#[path]` modules, and marks an answer as partial when a file cannot be parsed. ([#27](https://github.com/Densetsu152637/Imperium-Tools/issues/27))
- `plan publish` asks before it writes a change again that a direct merge on the target branch dropped. ([#30](https://github.com/Densetsu152637/Imperium-Tools/issues/30))
- `plan publish` says when the target branch was rewritten or a shallow clone lacks its history, and advises deciding item by item. ([#13](https://github.com/Densetsu152637/Imperium-Tools/issues/13))
- `merge-train` stops when a check run or workflow run was interrupted by the CI system, also beside a failing gate. ([#54](https://github.com/Densetsu152637/Imperium-Tools/pull/54))
- `context`: a hook that uses the library is told when Windows could not verify the permissions of the private index. ([#53](https://github.com/Densetsu152637/Imperium-Tools/pull/53))
- This repository's CI runs in full on temporary merge-train branches, and the Windows calculator checks have time to finish. ([#51](https://github.com/Densetsu152637/Imperium-Tools/issues/51))

#### Security

- Add CAS regressions for missing protections, CLI bytes across confinement adapters, parent CPU enforcement, and macOS network refusal per protection layer, with a removal check for the macOS descriptor limit.
  - Correct the macOS claim of the CAS worker: Seatbelt denies network use, the descriptor limit denies socket creation. The Seatbelt profile alone does not stop a bare socket from being made.
