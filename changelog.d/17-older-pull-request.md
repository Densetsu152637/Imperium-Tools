---
section: Changed
---
- `publish` never changes the live plan by itself any more. Changes that others made on the target branch are listed node by node and field by field, and taken in only with `--take main`. The answer needs the `--digest` that the list printed. `--take base=<ID,...>` is now `--take main=<ID,...>`, and `--take main` or `--take live` without IDs answers for the whole list.
- `publish` keeps one batch instead of many, and starts the same few Git processes however long a pull request stays open.
