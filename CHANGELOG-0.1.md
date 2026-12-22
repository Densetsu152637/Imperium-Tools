# Changelog 0.1

### 0.1.0

#### Added

- Repository skeleton: plugin manifests for Claude Code and Codex, repository checks, two CI lanes, issue and pull request templates, and a release check that publishes nothing.
- The plan tool with its page view, the usage report and the changelog assembler, imported from Imperium-Doctrine, each with a skill that runs only when called. `plan.mjs --version` names the copy, `IMPERIUM_PLAN_*` settings join the older `DOCTRINE_PLAN_*` ones, and the plan formats that two copies share are written down and tested against the previous release.

#### Fixed

- The usage report weighed cache reads and writes with one factor for every model. It now takes weights per model family and per cache lifetime (5-minute, 1-hour) from Anthropic's public price list, and prints the page and the date it was checked. "Units" changes meaning: each model is weighed with its own ratios to its own base input price, and a model that is not in the table adds no units and is listed as unknown, so totals differ from earlier reports. In the JSON output, `weights` is now keyed by model family, with `cacheWrite5m` and `cacheWrite1h` in place of `cacheWrite`; `priceTable`, `unknownModels` and the per-lifetime cache write counts are new. A cache write recorded as a lifetime split with a zero total is now counted.
- A plan edit no longer fails when Windows briefly refuses to replace or delete a file that another process has open: the plan tool repeats it for up to 2 seconds, then gives up with an error and leaves the plan as it was. An undo restores each file whole, and says so if it cannot.
- Every plan command refuses while `.plan.txn.json` exists in the plan folder, which a later version will use for crash repair.
