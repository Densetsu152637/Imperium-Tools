# merge-check

Answers one question: may this pull request head be merged? It reads GitHub and prints the answer. It never merges, marks ready, cancels or restarts anything. Needs Node 24 or later and `gh`, signed in.

```
node tools/merge-check.mjs 12 --repo owner/name --head <full sha> --class ordinary --evidence hosted-ci --gate "CI gate"
```

| Option | Meaning |
| ------ | ------- |
| `--repo <owner/name>`, `--head <sha>` | the repository, and the full commit sha you mean to merge |
| `--class` | `ordinary` (into a release train), `security`, or `train` (a train into the main branch) |
| `--evidence` | `local-proof` or `hosted-ci`. Where several settings apply, pass the stricter one, `hosted-ci`; the tool reads no settings |
| `--gate <check name>` | a check that must have succeeded, under every class and evidence; repeatable; required for `security` and `train` |
| `--proof-script <file>`, `--receipt <file>` | for `local-proof`: run as `node <script> verify <receipt> --head <sha>`; exit 0 accepts |
| `--checkout <folder>` | where that script runs (default: the current folder); it needs the commit |
| `--max-open <n>` | the repository's own limit of open pull requests, for a warning |
| `--method` | `merge` (default), `squash` or `rebase`, for the printed command |
| `--json` | `{ verdict, pr, head, class, evidence, reasons, warnings, command }` |

The script named by `--proof-script` is run as given: name one you trust, not one from the pull request.

## What refuses

For every class and evidence:

- the pull request is not open, is a draft, conflicts with its base, or has another head;
- no check run or commit status is reported for the head;
- the newest run of any check or workflow ended other than success, neutral or skipped (a cancelled newest run included);
- a job never got a runner (`cannot run here`, with `billing block` where GitHub says so; with two or more, it says to stop and ask the owner);
- a check that branch protection or a ruleset of the base requires has not passed;
- a `--gate` check is not reported, not finished or did not succeed.

A newer run of the same workflow and event replaces the older run: none of the older run's checks count, and a check the newer run has not created yet is not reported. Checks of other apps count by their newest per name.

Then, by case:

| Case | Also needed |
| ---- | ----------- |
| `ordinary`, `local-proof` | the base is a `release/` branch and the receipt is accepted. Unfinished checks other than gates and required ones are not waited for |
| `ordinary`, `hosted-ci` | without `--gate`, every run finished and one succeeded |
| `security`, `train` (either evidence) | at least one `--gate` named, and every run finished |

A run in progress on the base branch, and more open pull requests than `--max-open`, are warnings.

## Exit codes

| Code | Meaning |
| ---- | ------- |
| 0 | may merge; the last line is `gh pr merge ... --match-head-commit <sha>` |
| 1 | refused, with the reasons |
| 2 | wrong usage |
| 3 | unknown: GitHub did not answer, or the answer was not understood |

## Limits

- The answer is true when it is read. `--match-head-commit` stops a moved head, not a check that changes afterwards.
- It does not judge reviews, the pull request's class, or whether the gate you name is the right one.
- A queued job that no runner will ever take looks like any queued job until GitHub ends it.
