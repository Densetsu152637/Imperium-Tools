---
section: Fixed
---
- `publish`: a version of a node that you had replaced or discarded no longer comes back unasked when an older, closed pull request of ours is opened again. `publish` remembers every version that it ever pushed, and stops with a conflict that says so.
- `publish` keeps one batch and a small memory instead of many batches, and starts the same few Git processes however long a pull request stays open.
