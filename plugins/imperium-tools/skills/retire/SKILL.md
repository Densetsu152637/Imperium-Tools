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

A sweep removes only worktrees shown as merged: a merged pull request's head, or commits that reached the integration ref through a merge. A clean worktree that is only pushed, or that looks freshly cut (its head is on the integration ref's own line, so a fast-forward or rebase merge without `gh` looks the same), is listed with the reason and kept; `--include-unmerged` removes those too. `--path` removes a named worktree whose work is safe elsewhere. Run either with `--dry-run` first.

Read the dry run's record, then repeat without `--dry-run`. Ignored files that count as build output are deleted with the worktree, so look at `buildOutput`. A retained worktree stays retained: do not force it. If a record has `leftBehind`, tell the user; do not delete that folder recursively.

Where the host does not set `CLAUDE_PLUGIN_ROOT`, the tool is under `tools/` two folders above this skill's folder. Reference: `tools/retire/README.md`.
