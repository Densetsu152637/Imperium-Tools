# Changelog 0.3

### 0.3.0

Contains everything of 0.2.2 ([changelog 0.2](CHANGELOG-0.2.md)).

#### Added

- **`imperium-cas`, a second plugin: exact maths for agents as a command-line tool.** One call starts a new worker that the operating system locks before it reads the expression, and ends it. A hook checks a command line before the shell sees it; a request file works without the hook. It needs uv 0.14.0 or newer and `setup`, which you agree to once. What is protected on which system, and what is not: [its README](plugins/imperium-cas/tools/cas/README.md).
- `code-search`: ask where a name is defined, who calls it, which types implement it, what a file declares and who imports it, in Rust, TypeScript, JavaScript, Python and Go. It needs ast-grep, which you install yourself.
- `merge-check`: ask whether one pull request head may be merged, by its class and the evidence required. It reads GitHub only and prints the merge command pinned to that head, or the reasons against.
- Five more tools, each with a skill that runs only when called: `context` (keeps large output outside the model's context), `merge-train`, `retire` (merged worktrees and their build output), `fresh-base` and `publish-check`. Imported from Imperium-Doctrine `release/0.19.0` at `121817c0b99de9ce69be36bbe38f0e21589ea00d`, from `scripts/<name>` and their tests. The context index now defaults to `imperium-tools` in the host folder (`IMPERIUM_CONTEXT_DIR` names an older one), and `publish-check` checks a result file or an attribution line only when the caller asks.
- `plan status` shows for each group what is left, merged, released and in which version, and waiting on the owner, plus postponed requests. It writes nothing. `sync --releases` reads the published releases it needs, and `add --requested` / `set <ID> requested` record the day the owner asked for something; earlier releases of the tool refuse a plan that uses that field.
- A `docs` tool: search a project's documents by section, show one section, check them for values that have drifted from their source and for deleted paths they still name, and write source values into their copies.

#### Changed

- `merge-train` merges only when a gate is named with `--require`, or with `--any-check`; a failed query for workflow runs stops it, and `--retire` also works after a normal run. `retire --sweep` removes only worktrees shown as merged unless `--include-unmerged` is given, and `retire` reports a folder Git left behind as `leftBehind`.

#### Fixed

- A folder written with a Windows short (8.3) name or reached through a linked parent is recognised as the same folder (`retire`, `code-search`, `docs`, `context`). A link itself never chooses the worktree it leads to.
- `retire` takes only the fetched remote's refs as proof that a branch is pushed. `docs` treats a number that goes on across a space, dash or range sign as partial, so `sync` does not write it; `docs check` says what it did not compare when no facts or sets are declared; and a long `docs outline` of a folder leaves out the deepest headings first.
