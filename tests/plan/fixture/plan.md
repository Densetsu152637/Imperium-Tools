# Plan: Sample import

Revision: 2026-12-01
Goals: the sample builds

## Node table

| ID | Status | Depends on | Owner | Paths | PR |
| -- | ------ | ---------- | ----- | ----- | -- |
| A1 | done (merged) | none | leaf | src/a, src/b | acme/app#3 |
| A2 | in progress (draft PR open) | A1 | leaf | src/a/x | https://github.com/acme/app/pull/4 |
| B1 | blocked (waiting on owner) | A1, A2 | | docs/ | |
| B2 | owner-deferred | none | | | #12 |
| B3 | unrefined | none | | | |

## Groups

- Group A: A1, A2
- Group B: B1, B2

## Node A1: First
- Objective: do the first thing
- Acceptance checks: it works
- Aliases: OLD1, OLD2

## Node A2: Second
- Acceptance checks:
  - first check
  - second check
