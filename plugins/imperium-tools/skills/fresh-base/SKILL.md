---
name: fresh-base
description: Worktree from the remote.
disable-model-invocation: true
---

# Fresh base

Cuts a new worktree from the fetched remote base instead of a possibly stale local branch, and checks later that a branch still descends from it. Needs Node 24 and `git`.

```
node "${CLAUDE_PLUGIN_ROOT}/tools/fresh-base.mjs" admit --repo <checkout> --branch <name> --path <worktree> [--base main]
node "${CLAUDE_PLUGIN_ROOT}/tools/fresh-base.mjs" check --path <worktree> --base-sha <sha>
```

Keep the printed `base_sha`. The hand-run form of the fetch is `git -C "<repository>" fetch --quiet <remote> "+refs/heads/<base>:refs/remotes/<remote>/<base>"`. A warning from `check` is reported, not fixed by a rebase.

Where the host does not set `CLAUDE_PLUGIN_ROOT`, the tool is under `tools/` two folders above this skill's folder. Reference: `tools/fresh-base/README.md`.
