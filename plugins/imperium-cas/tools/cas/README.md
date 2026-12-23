# Computer algebra core (SymPy)

Not usable yet: there is no setup, no skill and no plugin here, so nothing starts it yet.

Imported from Imperium-App, `sidecars/cas` at commit `7babea95b347a579b6502324e525c6cc92473774`, without its MCP front. The tests are in `tests/cas/` and run in the `python` job of CI.

## One call

`python -I -B -m imperium_cas run [--json] [--latex]` reads one request from standard input, calculates each calculation in a new worker (at most 4 at once, the whole call at most 100 s), prints the answer and ends. `functions [--json]` lists the eleven functions and their input schemas. `status [--json]` starts one worker and reports each protection as on or missing.

```json
{"schema":"cas-request/1","calculations":[{"id":"a","function":"solve","args":{"equations":["x^2 = 4"]}}]}
```

```text
a: {-2, 2} (complex)
complete: 1 of 1, 0 failed
```

The request is at most 1 MiB with 1 to 32 calculations. The output is at most 24 KiB; a result that does not fit is left out whole (`cut`). Exit status: 0 all answered, 10 complete with at least one failed, 2 a bad command line or request with nothing calculated, 4 a protection is missing and nothing was calculated, anything else a failure.

`--outer broker|seatbelt|bwrap` names the confinement the caller says it has built around the command (Windows, macOS, Linux). Without a working broker, `--outer broker` calculates nothing. `seatbelt` and `bwrap` are not checked: the command cannot tell whether that confinement is there.

## Locks

Each worker locks itself after it has warmed up and before it reads the expression. If a step cannot be set up, nothing is calculated.

- Linux (x86-64 and arm64, with Landlock and seccomp): no file can be opened or changed, no socket or process made, no signal sent to another process; the worker dies with its front.
- macOS: a sandbox profile that denies everything. Memory is only polled by the front, so a worker can go over the limit for a moment. A worker can outlive a killed front: it then runs until its CPU limit, its memory unwatched, and one that uses no CPU is not ended.
- Windows: low integrity, and a job with one process, memory and CPU limits and no desktop access.

**On Windows the workers can still read your files, send data over the network and write to the few folders marked low integrity.**

## Protections

`tests/cas/removal.py` removes each one in a copy and requires its test to fail.

| ID | Protection | Systems |
| --- | --- | --- |
| P1 | names are checked | linux, windows, macos |
| P1 | fixed function table | linux, windows, macos |
| P2 | size guard | linux, windows, macos |
| P2 | expansion estimate | linux, windows, macos |
| P2 | output cap | linux, windows, macos |
| P3 | audit hook | linux, windows, macos |
| P4 | no generated code inside SymPy | linux, windows, macos |
| P5 | a worker answers one call | linux, windows, macos |
| P6 | CPU limit | linux, macos, windows |
| P7 | memory limit | linux, windows |
| P7 | memory polled by the front | macos |
| P8 | wall clock | linux, windows, macos |
| P9 | empty environment | linux, macos, windows |
| P10 | no other program | linux, windows, macos |
| P11 | no network | macos, linux |
| P12 | no change to files (Seatbelt) | macos |
| P12 | no change to files (Landlock) | linux |
| P12 | no change to files (seccomp) | linux |
| P12 | no change to files (low integrity) | windows |
| P13 | no new descriptor or process | linux, macos |
| P13 | no core files | linux, macos |
| P13 | no desktop access | windows |
| P14 | no worker outlives the front | linux, windows |
| P14 | a worker left by its front ends at its CPU limit | macos |
| P15 | a missing step stops the call (linux) | linux |
| P15 | a missing step stops the call (macos) | macos |
| P15 | a missing step stops the call (windows) | windows |
| P16 | no call without the front's rule | linux |
| P17 | narrowed descriptor commands | linux |
