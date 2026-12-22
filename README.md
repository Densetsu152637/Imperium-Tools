# Imperium-Tools

Standalone tools for working with AI coding agents: small programs with a clear input and output that keep facts out of the model's context until they are needed. They work on their own, and other Imperium projects carry a pinned, verified copy of a release.

**Status:** nothing is released yet. The repository holds its skeleton and no tool. The first release is planned to bring these from [Imperium-Doctrine](https://github.com/Densetsu152637/Imperium-Doctrine):

- the plan graph: a dependency graph of work, with checks, views and task selection
- the usage report
- the changelog assembler

An exact-maths server (computer algebra over MCP) from [Imperium-App](https://github.com/Densetsu152637/Imperium-App) is planned for a later release.

## Principles

- A tool does one thing, runs offline and adds no service.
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
| `plugins/imperium-tools/` | the plugin: one manifest per host; tools and skills will go here |
| `scripts/check-repo.mjs` | repository checks |
| `tests/` | Node tests |
| `docs/` | maintainer documents |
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
