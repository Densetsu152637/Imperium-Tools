---
name: publish-check
description: Check before a push.
disable-model-invocation: true
---

# Publish check

A read-only check of the checked-out branch before publication. It checks that the tree is clean, the head equals the reviewed commit, the changed paths equal the claims, and the PR body passes any requested checks. Needs Node 24 and Git.

```
node "${CLAUDE_PLUGIN_ROOT}/tools/publish-check.mjs" --repo <path> --branch <name> --reviewed-head <sha> --claimed-path <file> [--remote <name>] [--base <branch>] [--pr-body <file>] [--attribution <regex>]
```

For a first push with a release or integration branch as the planned PR target, use `--base <branch>` with the destination remote, for example `--remote origin --base release/0.19.0`. Verify the planned target and refresh the remote's tracking refs through your authorized workflow if their freshness is uncertain. Inspect `comparisonRef` and `comparisonCommit`. If the destination topic already has a tracking ref, omit `--base` for the update check.

Use `--pr-body` and an attribution pattern matching the tool you actually used if attribution needs checking. Exit 0 is ready, exit 1 is a failed check, and exit 2 is a usage or Git error. A field in `unchecked` is outside the ready verdict.

Where the host does not set `CLAUDE_PLUGIN_ROOT`, find the checker in `tools/` two folders above this skill's folder. See `tools/publish-check/README.md` for details.
