# Computer algebra core (SymPy)

Not usable yet: there is no setup, no skill and no plugin here, and the kernel limits on network and file access are not built.

Imported from Imperium-App, `sidecars/cas` at commit `7babea95b347a579b6502324e525c6cc92473774`, without its MCP front. The tests are in `tests/cas/` and run in the `python` job of CI.

## One call

`python -I -B -m imperium_cas run [--json] [--latex]` reads one request from standard input, calculates each calculation in a new worker (at most 4 at once, the whole call at most 100 s), prints the answer and ends. `functions [--json]` lists the eleven functions and their input schemas.

```json
{"schema":"cas-request/1","calculations":[{"id":"a","function":"solve","args":{"equations":["x^2 = 4"]}}]}
```

```text
a: {-2, 2} (complex)
complete: 1 of 1, 0 failed
```

The request is at most 1 MiB with 1 to 32 calculations. The output is at most 24 KiB; a result that does not fit is left out whole (`cut`). Exit status: 0 all answered, 10 complete with at least one failed, 2 a bad command line or request with nothing calculated, anything else a failure.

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
| P8 | wall clock | linux, windows, macos |
