---
section: Added
---
- `publish` brings a live plan back into its branch: one commit for each batch, one pull request, never a forced push. It takes in changes from the target branch, stops without a change when a node was changed on both sides, and goes on after an interruption.
- `history --verify` names plan files that were changed without the tool, and `live adopt --dry-run` compares another copy with the live plan.
