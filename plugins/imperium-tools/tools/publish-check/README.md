# Publish check

`node publish-check.mjs --repo <path> --branch <name> --reviewed-head <sha> [--claimed-path <p> ...] [--pr-body <file>] [--attribution <regex>] [--remote <name>]` is a read-only check before a push and before `gh pr create` or `gh pr ready`.

It prints JSON: `clean`, `head`, `reviewedHeadMatches`, `aheadOfReviewed`, `pathsClaimedNotInCommit`, `pathsInCommitNotClaimed` (each at most 50 paths), `prBodyFields` (`body` and `validation` with `--pr-body`, and `attribution` with `--attribution`), `pushRef` (`<remote> HEAD:refs/heads/<branch>`), `ready`, and `unchecked` when the caller left something out. Changed paths are compared with `<remote>/<branch>`, else `<remote>/HEAD` or `<remote>/main`. Exit 0 when ready, 1 when not, 2 on a usage or git error. It never fetches, pushes or opens a pull request.

## Result files

A project with a report format of its own can have it checked too. It imports `main` or `runCheck` and passes `checkResult(file, pointer, env)`, which returns `{ match, problem }`. Then `--result <file>` is required, `--pointer <line>` is accepted and the report has `pointerMatchesFile`. Without a checker both options are refused.

`git` and `gh` are started by absolute path, found in the absolute entries of `PATH`: relative and empty entries are skipped, so none is taken from the current folder by name.
