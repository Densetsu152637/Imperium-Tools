# Computer algebra (SymPy)

The tool of the `imperium-cas` plugin: a command (`tools/cas.mjs`), one skill that an agent may start, and one hook that checks a command line before the shell reads it. There is no server and nothing runs in the background.

The package comes from Imperium-App, `sidecars/cas` at commit `7babea95b347a579b6502324e525c6cc92473774`, without its MCP front.

## Use

Needs Node and `uv` 0.14.0 or newer. `node cas.mjs setup` says what it would fetch; `setup --yes` fetches it (the only step that uses the network). `status` shows each protection, `remove` deletes what setup made. `cas.mjs` lies one folder above this one.

**A person or an agent** writes a request file and runs `node cas.mjs run --file request.json [--json] [--latex]`:

```json
{"schema":"cas-request/1","calculations":[{"id":"a","function":"solve","args":{"equations":["x^2 = 4"]}}]}
```

```text
a: {-2, 2} (complex)
complete: 1 of 1, 0 failed
```

`functions` lists the eleven functions and their inputs and shows one direct call for each. When using a request file, write it with a file tool. Ask the user before `setup --yes`.

Copied text is normalised (typographic minus, times, superscripts, pi) and shown as `read` and `changed`; what could be read two ways is refused.

A request is at most 1 MiB with 1 to 32 calculations, each in a new worker; the call ends within 100 s. Output is at most 24 KiB; a result that does not fit is left out whole (`cut`). Exit status: 0 all answered, 10 complete with at least one failed, 2 bad command line or request, 3 not set up, 4 a protection is missing and nothing was calculated, anything else a failure.

Times on the hosted runners (median of 10): one direct call 1.6 to 2.1 s (Linux x86-64 2.1, arm64 1.8, Windows 2.0, macOS 1.6), a batch of 10 5.1 to 8.1 s (8.1, 5.1, 6.9, 7.4). Nearly all of it is start-up.

### The direct form and the hook

`node '<plugin>/tools/cas.mjs' simplify '(x^2 - 1)/(x - 1)'`. The hook (Claude Code and Codex, `PreToolUse` for shell commands that name `cas.mjs`) accepts a line only if it is already exactly one such call. It normalises the text inside the quotes and adds `--check <mark>`. Without a matching mark the tool exits 2. The hook identifies unsupported options and values in calculation calls and gives a corrected call or an example. The mark indicates that the line arrived whole. Claude Code receives the rewritten line for its usual permission checks, and Codex asks you to send the rewritten line. `status` ends with `direct form: yes` when the hook is active.

Write matrix rows as nested brackets and select the operation with `--operation`. For a determinant, use `node '<plugin>/tools/cas.mjs' matrix '[[2, 1], [1, 3]]' --operation 'det'`. The hook keeps the original rows and options when it can suggest a syntax fix. CAS validates the calculation inputs when you run the call. If the hook detects a missing or invalid argument, it names that argument and labels the sample call as an example. See `functions` for all supported matrix operations.

- **Without the hook** (another host, a Codex hook you have not trusted, an old Claude Code) there is no direct form: use `run --file`. A line with a second command is then not stopped by anything of this tool; only your host's permission rules see it.
- **A hook is a guard rail, not a wall.** It protects against text that was copied into a formula, not against an agent that sets out to run something else.
- **Automatic approval is off.** To turn it on, write `{"autoApprove": true}` by hand into `settings.json` in the data folder below. With it on, you are not asked before a direct calculation or `status` call that the hook itself wrote runs; nothing else is approved. The hook names Node by its full path in those lines. No command of the tool writes this file.

### Where things lie

The environment, and `settings.json`, are in `imperium-tools/cas` below a folder your own variables choose: `LOCALAPPDATA` on Windows, `HOME` (`Library/Application Support`) on macOS, `XDG_DATA_HOME` or else `HOME` (`.local/share`) on Linux. Whoever can set these variables chooses which environment is run and whether approval is on. `setup` never uses a `uv` in or below the current folder, and does not rebuild a finished environment (`remove` first). If the command is killed, its Python and its workers end with it.

`--outer broker|seatbelt|bwrap` names the confinement the caller says it has built around the command. Without a working broker, `--outer broker` calculates nothing; `seatbelt` and `bwrap` are not checked.

## Locks

Each worker locks itself after it has warmed up and before it reads the expression. If a step cannot be set up, nothing is calculated.

- Linux (x86-64 and arm64, with Landlock and seccomp): no file can be opened or changed, no socket or process made, no signal sent to another process; the worker dies with its front.
- macOS: a Seatbelt sandbox profile that denies by default, so no file can be opened or changed, no process made and no signal sent to another process, and a descriptor limit of 0. For the network, Seatbelt denies network use, the descriptor limit denies socket creation: under the profile alone a bare socket can still be made, but connecting, binding, listening and sending a UDP datagram are refused (tested with IPv4). Memory is only polled by the front, so a worker can go over the limit for a moment. A worker ends with its front; one stuck inside C code ends at its CPU limit at the latest.
- Windows: low integrity, and a job with one process, memory and CPU limits and no desktop access.

**On Windows the workers can still read your files, send data over the network and write to the few folders marked low integrity.**

## For other programs

The app and other callers may start the Python package directly: `python -I -B -m imperium_cas run|status|functions`, the workers are `imperium_cas.worker` with `--cpu-seconds` and `--memory-mib`, front and worker speak length-prefixed frames (`framing.py`), `--outer NAME` states the confinement built around the front and `IMPERIUM_CAS_BROKER` names the broker. Requests follow the schema `cas-request/1`, results `cas-result/1`. Exit statuses of the package: 0, 10, 2, 4 as above. On Windows a front started from a virtual environment starts its workers with the base interpreter, told to use that environment's packages, because a worker's job allows one process.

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
| P13 | no socket made (descriptor limit) | macos |
| P13 | no core files | linux, macos |
| P13 | no desktop access | windows |
| P14 | no worker outlives the front | linux, windows, macos |
| P15 | a missing step stops the call (linux) | linux |
| P15 | a missing step stops the call (macos) | macos |
| P15 | a missing step stops the call (windows) | windows |
| P16 | no call without the front's rule | linux |
| P17 | narrowed descriptor commands | linux |
| P17 | narrowed futex operations | linux |
| P17 | affinity of the own process only | linux |
| P18 | consent before setup | linux, windows, macos |
| P19 | only what the lock hashes name | linux, windows, macos |
| P20 | filtered environment for uv | linux, windows, macos |
| P21 | no program from the current folder | linux, windows, macos |
| P22 | no network path or device as a file | linux, windows, macos |
| P23 | character set on the command line | linux, windows, macos |
| P24 | direct form only with its mark | linux, windows, macos |
| P25 | only one call passes the hook | linux, windows, macos |
| P26 | no calculation outlives the command | linux, windows, macos |
