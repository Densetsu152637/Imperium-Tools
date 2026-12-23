---
name: publish-check
description: Check before a push.
disable-model-invocation: true
---

# Publish check

A read-only check of the checked-out branch before it is pushed or its pull request is opened: clean tree, head equal to the reviewed commit, changed paths equal to the claimed ones, and optionally the PR body. It never fetches or pushes. Needs Node 24 and `git`.

```
node "${CLAUDE_PLUGIN_ROOT}/tools/publish-check.mjs" --repo <path> --branch <name> --reviewed-head <sha> --claimed-path <file> [--pr-body <file>]
```

Exit 0 is ready, 1 is not ready, 2 is a usage or git error. A field listed in `unchecked` is not covered by `ready`.

Where the host does not set `CLAUDE_PLUGIN_ROOT`, the tool is under `tools/` two folders above this skill's folder. Reference: `tools/publish-check/README.md`.
