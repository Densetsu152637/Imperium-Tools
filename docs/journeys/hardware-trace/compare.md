# hardware-trace-01-compare • Compare a workload with its CPU target

**Persona**

A developer with a browser, using a keyboard or screen reader.

**Goal**

See whether two processes together stayed near 25% of machine capacity and identify gaps.

**Entry state and preconditions**

Start in the checkout with Python 3.12+, two authorized long-lived process IDs on Windows or Linux, and a private writable folder. Use fresh file names outside the checkout. For offline review, start at step 2 with a trace containing two processes. The commands of steps 1 and 2 have run on one Windows computer with two test processes. The page itself, steps 3 to 6 and Linux are unverified until walked.

## Steps

| # | Intent | Action | Expected visible result |
| - | ------ | ------ | ----------------------- |
| 1 | Record a short interval | From `plugins/imperium-tools/tools`, run `python -B hw_trace capture --duration 15 --pid 123 --pid 456 --out run.jsonl` using the actual IDs and private output path | The terminal reports the host observation count and two selected processes |
| 2 | Compare a window | Run `python -B hw_trace report run.jsonl --from 2 --to 12 --expect sum/cpu=25 --out run.html` with the matching paths, then open the file | Hardware trace shows the 2–12 s range, completion status, capture start and source cadence. The CPU panel has a dashed 25% reference, machine, both PIDs and SUM |
| 3 | Isolate the workload | Toggle the Machine checkbox in the CPU panel | Its line disappears. The scale, numbers and other traces stay fixed. Toggle again to restore |
| 4 | Examine a device | Choose the Drives filter, then expand the physical disk readings | Separate charts show busy percent and read/write B/s per device, or a message about absent counters |
| 5 | Check missing samples | Choose All and expand Coverage and sources | Cadences, availability and any timestamped problems appear. Missing readings break the line. A partial PID total is never compared as SUM |
| 6 | Revisit offline | Disconnect from the network and reopen the saved file | The same numbers, legends, selected time range and reference are available without a running recorder |

## Success criteria

The visible mean, peak, coverage, units, selection and difference from the reference are readable. The original trace remains usable for another time range.

## Edge and error branches

| Step | Condition | Expected result and recovery |
| ---- | --------- | ---------------------------- |
| 1 | Duplicate PID, denied output, existing file | Clear terminal failure. Correct IDs or choose a new writable path |
| 1 | Ctrl+C after several readings | The command exits with cancellation. Open the partial trace and see a non-complete status |
| 1 | The recorder's helper process does not end | The terminal names its PID and the recording is kept. It is partial, with exit code 4, if the helper had not reported that it was done. End that Python process if it stays |
| 1–2 | Worker timeout or missed endpoint | Exit code 4. Open the partial file and check the capture status for Partial · timeout or Partial · missed. Retry with a new path |
| 2 | Bad trace, invalid range, wrong metric or unit | An error appears in the terminal. Correct the arguments or select a valid trace |
| 2–3 | Denied or exited process | No invented zero. Only complete samples enter SUM. Partial amounts include the contributor count |
| 4–5 | Sensor unavailable or empty window | Missing readings are identified. Extend the window or check source availability |

## Accessibility per step

| Step | Keyboard | Screen reader | Contrast | Focus |
| ---- | -------- | ------------- | -------- | ----- |
| 1–2 | Enter runs commands | Terminal reports outcome, page has one main heading | System terminal colours | Terminal prompt then page start |
| 3 | Tab and Space | Checkbox label and state, series summary and units | Visible ring and differentiated strokes | Remains on the checkbox |
| 4–5 | Tab, arrows and Space | Named filter group, disclosure labels and state | Text and ring distinguish selection | Remains on the active control |
| 6 | Browser reopen shortcut | The same heading and summaries | Labels remain readable | Page start |

## Variants

Check 360 px and 1440 px, 100% and 200% text, light, dark, forced colours and reduced motion. The page has no animation.

## What changed

- 2026-12-26. Step 1 names a helper process that does not end. The commands of steps 1 and 2 were run on Windows.
- 2026-12-26. Steps 1–2 distinguish provider failures and missed final observations. In Processors, measured clocks appear before nominal clocks.
- 2026-12-26. Introduced steps 1–6 for explicit capture and offline comparison.
