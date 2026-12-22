# Plan: Sample ecosystem roadmap

## Node table

Single authoritative store for the sample. 2 nodes, 1 edges and 2 gates (revision 11.7).

### Group: Build track

- Group ID: `build`. Goal: Ship the sample.
- Rollup: in progress (1 of 2 nodes done).
- Gate J1 (converted from a root-only join): must hold before gate J2 can start.
  - [ ] (J1) every input is done: ai#902 (node ai#901)
  - [ ] (J1) Confirm [design](../design/sample.md#entry).
- Gate J2 (new in revision 11.7): must hold before BUILD/2 can start.
  - [ ] (J2) every input is done: gate J1
  - [ ] (J2) Approve the build.

| ID | Kind | Status | PR | Depends on | Owner | Paths |
| --- | --- | --- | --- | --- | --- | --- |
| ai#901 | pr | done | ai#901, research#905 | none | leaf | `ai:src/path` (`file.rs`) |
| BUILD/2 | pr | pending (security-critical) | — | ai#901 | root | `ai:src/next` |

## Dependency graph

A derived preview.

## PR node bodies

### Bodies: Build track

#### PR node ai#901

- Title: First node. Kind: pr. Status: done. PR: ai#901, research#905.
- Aliases: ai#902.
- Merged in revision 11.6 (SAMPLE/reshape, size class (a)): code and docs.
- Checklist:
  - [x] (ai#902) Verify [the original checks](#original-checks).
    A continuation.
- Outcome: Merged with the notes intact.

#### PR node BUILD/2

- Title: The build. Kind: pr. Status: pending (security-critical). PR: —.
- After Imperium-AI#21 (a former plan issue).
- Checklist:
  - [ ] The job succeeds.

## Moved to GitHub issues

| ID | Issue | Status when moved | PR |
| --- | --- | --- | --- |
| BUG | [Imperium-AI#23](https://github.com/Densetsu152637/Imperium-AI/issues/23) | pending | — |

### BUG: Imperium-AI#23

- Issue: Immutable issue history.
- Checklist (kept as history):
  - [ ] (BUG/ALIAS) A former acceptance check.
