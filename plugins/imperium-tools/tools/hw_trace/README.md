# Hardware trace

Compare a workload with the whole machine and a target you set. Capture runs in the foreground for a fixed period on Windows or Linux. You can reopen the recording later on either system or macOS to produce another offline HTML report. Both commands use Python 3.12 or later and the standard library. They require no monitoring application, package installation or network connection.

## Record and compare

Use a private local folder outside your checkout for the outputs. The examples assume that folder is your current directory and `TOOLS` points to the installed plugin's `tools` folder. Each `python` or `python3` here must be 3.12 or later, so check `--version` first.

In PowerShell, record the machine and the recorder itself for 15 seconds.

```powershell
python -B "$env:TOOLS/hw_trace" capture --duration 15 --pid self --out run.jsonl
python -B "$env:TOOLS/hw_trace" report run.jsonl --out run.html
```

Open `run.html` in a current browser. **Compare** overlays machine, individual PID and SUM channels. Toggle a legend checkbox to hide a line without changing the scale. **Processors**, **Graphics** and **Drives** group charts by counter. Expand **Coverage and sources** for configured memory speeds, observation counts, missing families and timestamped problems. The file contains inline SVG and CSS, with no scripts or external assets.

To track two already running processes, replace 123 and 456 with authorized PIDs. This example checks whether their combined CPU use averaged 25% between seconds 2 and 12, with a separate machine memory target of 8192 MiB.

```sh
python3 -B "$TOOLS/hw_trace" capture --pid 123 --pid 456 --duration 15 --out workload.jsonl
python3 -B "$TOOLS/hw_trace" report workload.jsonl --from 2 --to 12 --expect sum/cpu=25 --expect machine/ram=8192MiB --out window.html
```

- Omit `--pid` to capture the machine alone. Repeat it for up to 16 distinct PIDs. `self` means this recorder. It never follows child processes, starts a workload or switches to another process when a PID is reused.
- `--duration` is in seconds. `--interval-ms` defaults to 500 (2 Hz) and accepts 100–60000. The first observation establishes the baseline for changes. The host also takes a final reading at the requested duration, even if the last interval is shorter. Windows performance counters and NVAPI run at most once a second, NVML at most twice a second. Record several seconds for those counters. Use `--os-only` to omit direct NVIDIA driver calls. No command launches a monitor or changes its settings.
- Use a new name for each `--out`. Both commands refuse to overwrite an existing file. Ctrl+C exits with code 130. Reopen a capture with at least one complete host row to see the available prefix marked partial. An invalid argument or I/O failure exits with code 2. Size limits exit with code 3. A missed host endpoint, provider timeout or worker error exits with code 4 and marks the recording partial. Success exits with code 0.
- `--from` and `--to` select elapsed seconds. A gauge belongs to the half-open window containing its observation. Omitting the end includes the last observed point. The report weights interval means by actual time covered, prorating at the edges, and excludes gaps. The mean of a gauge uses recorded points only. A peak time for an interval refers to the end of its displayed portion.
- Copy the channel key under a legend label into `--expect`. Give one non-negative target per key in that chart's units, with an optional matching unit suffix. Up to 64 targets can share the same window. For instance, `--expect pid.123/read=1048576B/s` draws a target of 1 MiB/s. The mean difference is actual minus expected. For percentages the difference is in percentage points.

## What each counter measures

| Chart | Source and meaning |
| --- | --- |
| Machine and PID CPU | A share of the entire machine's CPU capacity. A saturated thread on four logical CPUs accounts for about 25%. Adjacent process tick deltas use the same capacity delta as the host. Windows uses system and process times plus native logical processor times. Multiple Windows processor groups disable ambiguous CPU shares. Linux uses `/proc/stat` and process start ticks, excluding duplicated guest times. |
| Logical processor clocks | Windows uses Processor Information **Actual Frequency** where available, with NUMA node and logical index. Power manager clock readings are separate and may report a nominal value. Linux reads sysfs scaling frequency where exposed. Logical processors include hardware threads. |
| CPU package | Windows Energy Meter RAPL package power converted from milliwatts to watts. Subdomains, DRAM and aggregate totals are excluded. |
| Memory | Machine physical memory used is total minus available. Per-process figures are resident memory or working set in MiB. Windows reads SMBIOS configured module transfer rates in MT/s when available. There is no measurement of live RAM clock frequency. |
| Physical disks | Busy percent, read B/s and write B/s for each enumerated disk. Windows uses PDH idle time and cumulative transferred bytes. A reappearing disk number or changed instance starts a new series, for example `disk.1.1`. A hardware swap with an unchanged instance between consecutive polls cannot be detected. Linux uses block devices with a sysfs device entry and kernel disk statistics. Partitions and aggregate instances are excluded. |
| Process I/O | Windows process read/write transfer counts cover all I/O, including non-disk traffic. Linux uses `rchar` and `wchar`. These rates can differ substantially from physical disk throughput. |
| Windows GPU | PDH groups process slices on the same engine, then reports the busiest measured engine per adapter. It keeps 3D, copy, video encode and decode engines distinct. It also reads dedicated memory usage for each available adapter and selected process. WDDM reports node 0 frequency, memory frequency and draw as a percentage of reference power on supported physical devices. |
| Optional driver data | System NVIDIA NVAPI provides one-second GPU, frame buffer (FB), video (VID) and bus (BUS) activity. System NVML may provide graphics and memory clocks, device memory used/total, watts, GPU and memory activity, encode/decode percentages and PCIe KB/s. Driver sampling windows vary. Memory activity, memory allocation and clock speed are distinct measurements. |

Device IDs on Windows use the local adapter identifier and physical index. Driver ordinals are local to each API. Never match them by index alone. Some hardware, drivers, containers and permissions expose only a subset. Unsupported counters and counter resets leave gaps. Missing samples never become zero.

**SUM** includes only the selected PIDs and only CPU share, resident memory, process read/write throughput and dedicated GPU allocation on the same adapter. A missing participant suppresses that observation from the complete sum and the target comparison. The report lists partial totals separately. Shared RAM pages or GPU allocations can be counted by more than one process. These sums describe the selected processes' accounting and can exceed physical occupancy. No PID is assigned a share of clock speed, power or an engine percentage it did not report.

## Recording contract and privacy

`imperium-hardware/1` is UTF-8 JSON Lines. The header contains platform, UTC start, requested duration, per-source intervals, selected PIDs with start tokens and any configured transfer rates. Each observation records source, scheduled slot, monotonic elapsed seconds, read span in seconds, scoped readings and any issues. Channel units come from [the versioned vocabulary](metrics.py). Each source has its own sequence. The host reads local counters in the foreground. On Windows the recorder starts one private copy of the current Python interpreter to isolate slow native calls. Each source keeps its own handles and cadence. The child verifies the original PID start tokens before collecting process GPU data. At the end the child stops its sources, releases their drivers, reports that it is done and exits. The recorder gives it five seconds for all of this, then terminates it and waits up to 10 more seconds, because a busy machine can need that long. A slow exit after the report leaves the recording complete. It is partial if the report does not come in time, for example because a driver is slow to release, if the child exits with an error even after the report, or if a source never sent a row. If the child is still running after both waits, the recorder finishes the file with everything it received and prints the PID of that Python process. End the process yourself if it does not end by itself.

A missing slot breaks the line. Host reads skip missed deadlines. Windows disk rates and the graph use the same collection midpoint. Driver gauges use the completion time. A read taking at least one source interval is marked stale and excluded. An interval following a stale baseline is excluded too.

The final record declares completion, cancellation, a size limit, missed endpoint or worker problem. Each line is flushed immediately and the file is synchronized periodically. An incomplete final line can be discarded after interruption. Malformed complete records, duplicate JSON keys, non-finite numbers, unknown schemas, unbound PIDs and out-of-order source times fail validation.

Limits are 24 hours, 36000 scheduled intervals plus the baseline, 1024 channels, 1.5 million readings and issue entries, 512 KiB per record and 64 MiB per recording. A large machine may hit a size limit before the requested end. Shorten the capture or increase the interval.

Recordings and reports can reveal workload timing, hardware configuration and selected process IDs. Keep them private. The recorder omits command lines, user names, executable paths and unrelated process histories. Windows GPU wildcard counters are reduced in memory before writing. The tool never uploads data.

Use a trusted local directory. Windows rejects remote drives, network paths, alternate data streams, junctions and other reparse points before opening a file. Keep the directory and its parents under your control while recording. Path checks cannot protect against concurrent replacement. On Unix the operator must also ensure the directory is on a local filesystem because mounted shares may appear as ordinary directories.

## Verification

[Hosted checks](../../../../.github/workflows/ci.yml) discover [the Python tests](../../../../tests/hw_trace) in the existing Python job. Most tests use synthetic counters and traces. A short recorder-only capture also runs on hosted Windows and Linux. The four example commands above were run on 26 December 2026 on one Windows 11 computer with an NVIDIA card and Python 3.13, the second pair from Git Bash as `python` with the PIDs of two test processes. Each exited with code 0, both recordings were complete and all sources gave readings. The pages were checked as files, not in a browser. The examples have not been run as written on Linux, where only the short hosted capture has run. Driver availability and visual accessibility need separate checks. See the [comparison journey](../../../../docs/journeys/hardware-trace/compare.md).
