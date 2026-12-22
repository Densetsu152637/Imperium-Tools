---
name: changelog
description: Changelog assembly.
disable-model-invocation: true
---

# Changelog assembler

From the project's folder, run `node "${CLAUDE_PLUGIN_ROOT}/tools/changelog-assemble.mjs" --version <x.y.z> --dry-run` with Node 24 or later, then without `--dry-run`, which writes `CHANGELOG-<x.y>.md` and deletes the fragments. Where the host does not set `CLAUDE_PLUGIN_ROOT`, the tool is `tools/changelog-assemble.mjs` two folders above this skill's folder.

The fragment format is in `tools/changelog-assemble/README.md`.
