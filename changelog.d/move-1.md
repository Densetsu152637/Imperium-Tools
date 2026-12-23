---
section: Added
---
- Five more tools, each with a skill that runs only when called: `context` (keeps large output outside the model's context), `merge-train`, `retire` (merged worktrees and their build output), `fresh-base` and `publish-check`. Imported from Imperium-Doctrine `release/0.19.0` at `121817c0b99de9ce69be36bbe38f0e21589ea00d`, from `scripts/<name>` and their tests. The context index now defaults to `imperium-tools` in the host folder (`IMPERIUM_CONTEXT_DIR` names an older one), and `publish-check` checks a result file or an attribution line only when the caller asks.
