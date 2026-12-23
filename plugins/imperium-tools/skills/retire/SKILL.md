---
name: retire
description: Remove merged worktrees.
disable-model-invocation: true
---

# Retire worktrees

Removes a worktree, with its ignored build output, when its work is proved safe elsewhere; anything else is kept with a reason. Needs Node 24 and `git`; `gh` is optional. Run it from outside the worktree it removes.

```
node "${CLAUDE_PLUGIN_ROOT}/tools/retire.mjs" --path <worktree> --dry-run
node "${CLAUDE_PLUGIN_ROOT}/tools/retire.mjs" --sweep --checkout <any checkout> --dry-run
```

A sweep removes every worktree whose work is safe elsewhere, not only merged ones: also a clean worktree whose branch is pushed but not merged, and one freshly cut with no commits of its own. Run it with `--dry-run` first.

Read the dry run's record, then repeat without `--dry-run`. Ignored files that count as build output are deleted with the worktree, so look at `buildOutput`. A retained worktree stays retained: do not force it.

Where the host does not set `CLAUDE_PLUGIN_ROOT`, the tool is under `tools/` two folders above this skill's folder. Reference: `tools/retire/README.md`.
