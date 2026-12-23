# Merge train

A merge queue for repositories that have none. `node merge-train.mjs --help` lists every option.

```
node merge-train.mjs --repo <owner/name> --base <branch> --checkout <path> --prs <n,n,...> --require "<gate check>" [options]
```

Name the check that decides whether a change may merge with `--require "<gate check>"` (repeatable). Without it, one successful check is enough even when every other one was skipped, so a train that never ran the tests would merge.

The listed pull requests are merged, in order, into a `train/` branch cut from the base. When the checks of that one head are green, each pull request is squash-merged with `--match-head-commit`; when they are red, the train is halved until the culprit is found. It prints a JSON summary: exit 0 nothing failed, 1 a culprit, a stop or an error after preflight, 2 usage or preflight error. CI must run for pushes to `train/**` branches.

## What it refuses

- a dirty checkout, one that is not a worktree, or a remote that does not match `--repo`;
- draft, closed or wrong-base pull requests, and forks or authors outside `--allow-author` unless `--allow-forks`;
- a head that moved while the train was built, or a merge conflict (that pull request is dropped);
- merging when the base moved, or when a merge commit does not sit on the tested base;
- deleting any branch it did not make itself.

`--dry-run` builds the train locally and pushes and merges nothing. `--retire` removes worktrees of merged heads with the [retire](../retire/README.md) rules. **Known defect:** it does so only when the run is interrupted; after a run that ends normally nothing is retired, so run `retire.mjs` afterwards.

`git` and `gh` are started by absolute path from `PATH`, never from the current folder or the repository.
