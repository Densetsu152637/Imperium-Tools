# plan-view-01-three-questions: answer the three questions about a plan

Persona: the owner of a plan with several repositories, who knows the projects but not the plan tool. Uses a desktop browser, a phone, or the keyboard only.
Goal: see what can start now, what holds up the most, and what one repository waits for in others.
Entry state: the page written by `plan.mjs view`, opened as a file, with no fragment in the address.
Preconditions: a plan with open items in at least two repositories, one of which waits for the other. The tests in `tests/plan/view-helpers.mjs` build such a plan.

## Steps

| # | Intent | Action | Expected visible result |
| - | ------ | ------ | ----------------------- |
| 1 | Get an overview | Open the page | The plan title, a table with one row per repository and six status columns, and the list "N open items" with the largest "Holds up" number first. "Holds up the most" is marked as current |
| 2 | See what can start | Choose "Can start now" | The heading says "N items can start now", with the same N as in the link. Every row says Ready |
| 3 | Narrow to a repository | Choose a number in the overview | The heading names the repository and status, the list has that many rows, and the address holds both filters |
| 4 | Find an item | Press `/` and type part of a title | The list and heading change while typing, and the cursor stays in the search box |
| 5 | Open it | Press the down arrow, then Enter | A panel shows the item's status, checks, pull requests, notes, "Waits for" and "Holds up". The list keeps its scroll position |
| 6 | See what must come first | Read "Must finish first" | The open items in numbered steps, each a link with its status in words |
| 7 | See it drawn | Choose "Draw it with its neighbours" | The item is outlined between what finishes first (left) and what waits (right). Links to other repositories are thick, blue and dashed, and the legend says so |
| 8 | See what a repository waits for | Choose "Waits for other repositories", then a repository | "X waits for N items elsewhere", each row with its own repository and the items of X that wait for it |

## Success criteria

- Reloading or bookmarking the address at any step shows the same view, and Back returns to the previous one.
- The numbers equal those of `ready` and `list --holds`.
- When an acceptance check declares an unfinished producer, the producer appears under the item's waits and the item stays out of “Can start now.” The plan's error notice gives the total, including known missing linked inputs, and previews up to three diagnostics. It gives distinct numbered acceptance failures priority. Affected pending items retain their full wait reasons.

## Edge and error branches

| Step | Condition | Expected result and recovery |
| ---- | --------- | ---------------------------- |
| 1 | The plan is empty | "This plan has no items yet" and how to add one |
| 1 | Repository names are missing from the alias map, or the plan has errors | A remark under the title names them |
| 1–2 | A producer is missing, an artifact version is retired, or an acceptance requirement belongs to a cycle | The notice names multiple affected checks and paths when they fit. It says how many diagnostics are shown when there are more and directs the owner to `check` for full details. Affected items are absent from “Can start now” |
| 4 | Nothing matches | "No item matches these filters." with a link that shows every item |
| 5 | The address names an item that is not in the page | "No item X in this page" with Close |
| 7 | More than 60 items | The count, the limit, and links to narrower choices |

## Accessibility per step

| Step | Keyboard only | Screen reader announcement | Contrast | Focus |
| ---- | ------------- | -------------------------- | -------- | ----- |
| 2 to 4, 8 | Tab and Enter; arrow keys move through the list | The new heading, as a status message | Tested at 4.5:1 for text in both themes | Stays on the control used |
| 5 | Enter opens, Esc closes | The item's heading | The same | Moves to the panel heading, then back to the row |
| 7 | Arrow keys move the drawing, `+` and `-` zoom, `0` fits it. Tab reaches every item | Each item's ID, title, status and repository | The same | A thick outline on the item |

## Variants

- Viewports: 375 px wide (filters behind a "Filters" button, overview folded, an open item replaces the list) and 1440 px wide.
- Themes and modes: light, dark, forced colours. The page has no animation.

## What changed

- 2026-12-26. Steps 1–2 preview multiple errors while keeping the overview bounded. Distinct numbered failures take priority, and linked errors share the count from `check`. Full acceptance paths remain in affected pending items' wait reasons.

- 2026-12-26. Steps 1–2 and 5–6 include acceptance requirements in the ready view, warnings and wait chains.

- 2026-12-22 PLAN-VIEW: first version.
