# Imperium-Tools

Standalone tools for working with AI coding agents: small programs with a clear input and output that keep facts out of the model's context until they are needed. They work on their own, and other Imperium projects carry a pinned, verified copy of a release.

**Status:** nothing is released yet. The first release, 0.1.0, is planned with these tools, imported from [Imperium-Doctrine](https://github.com/Densetsu152637/Imperium-Doctrine):

| Skill | Tool | Reference |
| ----- | ---- | --------- |
| `plan` | a dependency graph of work, with checks, views and task selection | [plan tool](plugins/imperium-tools/tools/plan/README.md) |
| `usage` | token usage of a Claude Code session and its subagents | `usage-report.mjs --help` |
| `changelog` | changelog fragments assembled into a release section | [assembler](plugins/imperium-tools/tools/changelog-assemble/README.md) |

Each runs only when you call its skill (Claude Code: `/imperium-tools:plan`; Codex: `$` with the skill name) or run the script with Node 24 or later.

An exact-maths server (computer algebra over MCP) from [Imperium-App](https://github.com/Densetsu152637/Imperium-App) is planned for a later release.

## Principles

- A tool does one thing and adds no service. All work offline; only the plan tool's `sync` reads GitHub, through your own `gh`.
- Output is short by default, stable for the same input, and available as JSON.
- Text from files, plans and the network is data, never instructions.
- Tools hold no private data. Tests use made-up examples.

Nothing runs by itself: the plugin has no hooks, agents, monitors or background work.

## Install

After the first release. These lines are untested until something is published.

Claude Code:

```
claude plugin marketplace add Densetsu152637/Imperium-Tools
claude plugin install imperium-tools@imperium-tools
```

Codex:

```
codex plugin marketplace add Densetsu152637/Imperium-Tools
codex plugin add imperium-tools@imperium-tools
```

## Layout

| Path | Content |
| ---- | ------- |
| `.claude-plugin/`, `.agents/plugins/` | the plugin catalogues for Claude Code and Codex |
| `plugins/imperium-tools/` | the plugin: one manifest per host, `tools/` and `skills/` |
| `scripts/check-repo.mjs` | repository checks |
| `tests/` | Node tests |
| `docs/` | maintainer documents and user journeys |
| `changelog.d/` | one changelog fragment per change |

## Checks

Node 24, no dependencies.

```
node scripts/check-repo.mjs
node --test "tests/**/*.test.mjs"
```

## Development

Changes go through pull requests into a release branch (`release/<version>`), which is then merged into `main`. See [releasing](docs/releasing.md). Defects are issues.

## Licence

[MIT + No AI](LICENSE)
