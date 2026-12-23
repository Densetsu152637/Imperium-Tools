---
section: Fixed
---
- `publish`: a version of a node that you had replaced or discarded no longer comes back unasked, neither when an older pull request of ours is opened again nor when Git merges one of its fields beside a change of somebody else. `publish` remembers every version that it ever pushed with its changed fields, stops with a conflict, and shows both values.
- `publish` stops when it has lost what it remembers. `publish --rebuild-memory` makes it again from the batches that are still there.
- `publish` keeps one batch and a small memory instead of many batches, and starts the same few Git processes however long a pull request stays open.
