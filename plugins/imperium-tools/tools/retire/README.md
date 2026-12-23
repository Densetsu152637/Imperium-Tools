# Retire

Removes merged worktrees and their build output, and nothing whose work is not safe elsewhere.

```
node retire.mjs --path <worktree> [--path ...] [--merged-head <sha> ...]
node retire.mjs --sweep --checkout <any checkout of the repository>
```

A sweep removes every worktree whose work is safe elsewhere, not only merged ones: also a clean worktree whose branch is pushed but not merged, and one freshly cut with no commits of its own. Run it with `--dry-run` first.

Options: `--integration <ref>` (default `<remote>/HEAD`, else `<remote>/main`), `--remote <name>`, `--no-fetch`, `--no-gh`, `--dry-run`. It prints a JSON record per worktree and the bytes freed. Exit 0: every named worktree retired, or the sweep ran; 1: a named worktree was retained; 2: usage or git error. Run it from outside the worktrees it removes.

A worktree is retained when it is the primary checkout or holds the current folder, is locked or detached from proof, has uncommitted or untracked work, or when nothing proves its head is safe (merged into the integration ref, pushed to a freshly fetched remote, a merged pull request, or a `--merged-head` you give). Removal never uses `--force`.

`git` and `gh` are started by absolute path from `PATH`, never from the current folder or the repository.
