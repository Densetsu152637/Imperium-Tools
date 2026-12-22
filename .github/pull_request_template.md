## Summary

<!-- What this pull request does, in two or three short sentences. -->

## Linked issue

Fixes #

<!-- Put the number of the issue this PR closes after "Fixes #". Bugs are tracked as issues, not roadmap nodes. Delete the line if no issue applies. -->

## Kind

<!-- Tick one box and delete the other. -->

- [ ] Node PR into the current `release/<version>` train: before merge into the train, the cheap lane must be green (Ubuntu only: the repository check and every `tests/**/*.test.mjs` file); CI may run more.
- [ ] Train PR into `main`: the full lane must be green on the train head (the repository check, and every `tests/**/*.test.mjs` file on Ubuntu, Windows and macOS).

## Changes

<!-- One bullet per change. -->

## Validation

<!-- Release-train policy. Node PR into the current release/<version> train: before merge into the train, the cheap lane must be green (Ubuntu only: the repository check and every tests/**/*.test.mjs file); CI may run more. Train PR into main: the full lane must be green on the train head (the repository check, and every tests/**/*.test.mjs file on Ubuntu, Windows and macOS). The gate check covers either lane. -->

<!-- List the checks that ran and their result. Checks not run, and why: name each one and the reason. -->

## Risk and rollback

<!-- What could break, and how to undo this change (revert commit, config switch, or data step). -->

## Checklist

- [ ] Base is the current `release/<version>` train branch for a node PR, or `main` for a train PR
- [ ] Affected docs are updated, or the PR says why none need it
- [ ] No secrets, tokens, keys or private paths are in the diff or the description
- [ ] If this is a security PR, the description names the OS coverage it needs and the result on each
