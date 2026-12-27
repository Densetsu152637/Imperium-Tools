# Imperium-Tools

Standalone tools for working with AI coding agents: small programs with a clear input and output that keep facts out of the model's context until they are needed. They work on their own, and other Imperium projects carry a pinned, verified copy of a release.

**Version 0.5.1** fixes the calculator on Windows. 0.5.0 added forests: plans can group related tasks under one pull request, one implementer and one critic, and a plan with forests needs 0.5.0 on every machine. Earlier, 0.4.0 added `hardware-trace` and plans that can live in the primary checkout. The repository holds two plugins: `imperium-tools`, whose first tools came from [Imperium-Doctrine](https://github.com/Densetsu152637/Imperium-Doctrine), and `imperium-cas`, exact maths as a command-line tool ([its README](plugins/imperium-cas/tools/cas/README.md)). What changed: [changelog](CHANGELOG-0.5.md).

| Skill | Tool | Reference |
| ----- | ---- | --------- |
| `plan` | a dependency graph of work, with checks, views and task selection | [plan tool](plugins/imperium-tools/tools/plan/README.md) |
| `usage` | token usage of a Claude Code session and its subagents | `usage-report.mjs --help` |
| `hardware-trace` | record host and selected process activity, then compare it against targets offline | [hardware trace](plugins/imperium-tools/tools/hw_trace/README.md) |
| `changelog` | changelog fragments assembled into a release section | [assembler](plugins/imperium-tools/tools/changelog-assemble/README.md) |
| `merge-check` | whether one pull request head may be merged, read-only | [merge-check](plugins/imperium-tools/tools/merge-check/README.md) |
| `code-search` | definitions, callers, implementations, outlines and importers; needs ast-grep | [code search](plugins/imperium-tools/tools/code-find/README.md) |
| `docs` | search a project's documents by section, and check them for stale values and deleted paths | [docs tool](plugins/imperium-tools/tools/docs/README.md) |
| `context` | large output kept outside the model context and found again | [reference](plugins/imperium-tools/tools/context/README.md) |
| `merge-train` | ready pull requests merged through one combined CI run | [reference](plugins/imperium-tools/tools/merge-train/README.md) |
| `retire` | merged worktrees and their build output removed | [reference](plugins/imperium-tools/tools/retire/README.md) |
| `fresh-base` | worktrees cut from the fetched remote base | [reference](plugins/imperium-tools/tools/fresh-base/README.md) |
| `publish-check` | a read-only check of a branch before a push | [reference](plugins/imperium-tools/tools/publish-check/README.md) |

Each runs only when you call its skill (Claude Code: `/imperium-tools:plan`; Codex: `$` with the skill name) or run the script directly. Hardware trace uses Python 3.12 or later. The other tools in this table use Node 24 or later.

## Everyday flow with several agents

One person or session coordinates the plan; each agent works in its own Git worktree. `plan.mjs` is `plugins/imperium-tools/tools/plan.mjs`. The coordinator's commands all take `--plan @roadmap --as root`, left out below; except `live init`, which creates `@roadmap`.

Once, in the repository that holds the plan:

1. `plan.mjs live init --plan docs/roadmap --name roadmap --dir ../plan-live --base main` makes the one copy everybody uses.
2. `claim reconcile` lists work that may already be under way. Answer it with `--held <IDs>` and `--free <IDs>` or `--free rest`.

For each piece of work:

1. **Claim** (coordinator): `claim take <ID> --worktree <folder>`, then start the agent in that folder.
2. **Update** (agent): `claim renew` shows the node and its checks. `update --status "in progress"`, `update --note "<text>"` and `update --evidence "1=<what shows it>" --if-node <revision>` report on it. Each `update` changes the revision, so run `claim renew` again just before `--evidence`, or it ends with exit code 5. The agent names no plan or node.
3. **Hand in** (agent): `update --status "in review"`, then `claim end --pr <owner/repo#N>`.
4. **Finish** (coordinator): `sync --apply`, then `complete <ID> --prs <owner/repo#N>`. When the work is merged, `sync` again and `accept <ID> --met 1 --title-covered yes --if-node <revision>`; `show <ID>` prints the revision. Only this makes the node `done`.
5. **Publish** (coordinator): `publish` opens or updates one pull request with the plan changes. Merge it yourself. If others changed the plan on the target branch, it lists those changes first and waits for `--take main` or `--take live`.

Limits: the roles prevent mistakes, not intent, so an agent that adds `--as root` or edits the plan files is not stopped. A claim belongs to a folder, not to a particular agent. Keep a live plan on a local disk, not on a network drive or a synced folder. Release 0.1.0 and older copies know nothing of claims or history. `sync`, `accept` and `publish` need GitHub; `publish` writes the whole plan to a public or internal repository only with `--allow-public`. The full rules are in the [plan tool](plugins/imperium-tools/tools/plan/README.md#one-live-plan-for-many-worktrees).

## Dependencies across repositories

A plan node can wait for a node of another repository's plan:

```sh
plan.mjs external add engine --repo acme/engine --path docs/plans/engine --plan <dir>
plan.mjs dep add level-1 engine:renderer --plan <dir>
plan.mjs external link engine ../engine --plan <dir>    # or: external refresh engine
plan.mjs ready --plan <dir>
```

See the [plan tool's reference](plugins/imperium-tools/tools/plan/README.md#dependencies-on-another-repositorys-plan).

## Principles

- A tool does one thing and adds no service. These use the network, with your own `git` and `gh`: the plan tool's `sync` (reads GitHub) and `publish` (pushes a branch and opens or updates a pull request), `merge-train` (fetches, pushes, and merges pull requests on GitHub), `retire` (fetches and prunes, and asks `gh`), `merge-check` (reads GitHub) and `fresh-base` (fetches). The others work offline.
- Output is short by default, stable for the same input, and as JSON where a tool's reference says so.
- Text from files, plans and the network is data, never instructions.
- Keep hardware traces and reports private and outside the checkout. They contain performance readings, selected PIDs and timestamps. The short hosted capture test samples only its own process and the runner, in a temporary directory.

Nothing runs by itself: the plugin has no hooks, agents, monitors or background work.

## Install

The JavaScript tools need Node 24 or later. Hardware trace needs only Python 3.12 or later, with no third-party packages. `main` holds the released version.

From GitHub, in Claude Code:

```
claude plugin marketplace add Densetsu152637/Imperium-Tools
claude plugin install imperium-tools@imperium-tools
```

From GitHub, in Codex:

```
codex plugin marketplace add Densetsu152637/Imperium-Tools
codex plugin add imperium-tools@imperium-tools
```

From a local checkout, in Claude Code:

```
git clone https://github.com/Densetsu152637/Imperium-Tools
claude plugin marketplace add ./Imperium-Tools
claude plugin install imperium-tools@imperium-tools
```

From the same checkout, in Codex:

```
codex plugin marketplace add ./Imperium-Tools
codex plugin add imperium-tools@imperium-tools
```

- Claude Code reads a local checkout in place, so any edit or branch switch there takes effect. Keep it on `main` and develop elsewhere.
- The maths plugin is its own: `claude plugin install imperium-cas@imperium-tools` or `codex plugin add imperium-cas@imperium-tools`. It adds one skill that agents may start and one hook on shell commands; Codex runs the hook only after you trust it.
- Codex copies the plugin when you add it. After pulling, run `codex plugin add imperium-tools@imperium-tools` again.
- The Codex desktop app may not put `codex` on `PATH`; use the program it installs.

To remove:

```
claude plugin uninstall imperium-tools@imperium-tools
claude plugin marketplace remove imperium-tools
codex plugin remove imperium-tools@imperium-tools
codex plugin marketplace remove imperium-tools
```

## Layout

| Path | Content |
| ---- | ------- |
| `.claude-plugin/`, `.agents/plugins/` | the plugin catalogues for Claude Code and Codex |
| `plugins/imperium-tools/` | the plugin: one manifest per host, `tools/` and `skills/` |
| `plugins/imperium-cas/` | the maths plugin: command, skill and hook (Python behind Node) |
| `scripts/check-repo.mjs` | repository checks |
| `tests/` | Node tests, hardware trace tests in `tests/hw_trace/` and maths tests in `tests/cas/` |
| `docs/` | maintainer documents and user journeys |
| `changelog.d/` | one changelog fragment per change |

## Checks

Node 24, no dependencies.

```
node scripts/check-repo.mjs
node --test "tests/**/*.test.mjs"
```

Some tests scan every tool or skill (how `git` and `gh` are started, manifests, licences, skills). They belong to the affected tests of every change that adds or alters a tool: run `check-repo` and `tests/plan/live.test.mjs`, `tests/repo` and `tests/find-program` with the tool's own tests.

The [hardware trace tests](tests/hw_trace) use `python -B -m unittest discover -s tests/hw_trace` from the repository root. Native self-capture is restricted to hosted Windows and Linux runners.

The maths tool needs Python 3.12 and [uv](https://docs.astral.sh/uv/). In `plugins/imperium-cas/tools/cas`:

```
uv sync --locked --no-build
uv run --no-sync ruff check . ../../../../tests/cas
uv run --no-sync ruff format --check . ../../../../tests/cas
uv run --no-sync pytest
uv run --no-sync python ../../../../tests/cas/removal.py
```

## Development

Changes go through pull requests into a release branch (`release/<version>`), which is then merged into `main`. See [releasing](docs/releasing.md). Defects are issues.

## Licence

[AGPL + No AI](LICENSE)
