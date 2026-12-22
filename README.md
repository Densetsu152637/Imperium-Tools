# Imperium-Tools

Standalone tools for working with AI coding agents: small programs with a clear input and output that keep facts out of the model's context until they are needed. They work on their own, and other Imperium projects carry a pinned, verified copy of a release.

**Status:** new, nothing released yet. The first tools move here from [Imperium-Doctrine](https://github.com/Densetsu152637/Imperium-Doctrine) and [Imperium-App](https://github.com/Densetsu152637/Imperium-App):

- the plan graph: a dependency graph of work, with checks, views and task selection
- the exact-maths server (computer algebra over MCP)

## Principles

- A tool does one thing, runs offline and adds no service.
- Output is short by default, stable for the same input, and available as JSON.
- Text from files, plans and the network is data, never instructions.
- Tools hold no private data. Tests use made-up examples.

## Development

Changes go through pull requests into a release branch (`release/<version>`), which is then merged into `main`. Defects are issues.

## Licence

[MIT + No AI](LICENSE)
