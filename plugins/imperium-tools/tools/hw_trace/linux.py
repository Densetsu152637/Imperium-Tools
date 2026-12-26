"""Unprivileged Linux host reader. Only named target directories are opened."""

import os
import re
from pathlib import Path

from .core import MIB, Cpu, Disk, Snapshot, Target

_FAILURES = (OSError, ValueError, IndexError, KeyError)


def _text(path: Path) -> str:
    with path.open("rb") as stream:
        value = stream.read(2 * MIB + 1)
    if len(value) > 2 * MIB:
        raise ValueError("oversized counter file")
    return value.decode("ascii", errors="replace")


def _fields(path: Path, wanted: set[str]) -> dict[str, int]:
    result = {}
    for line in _text(path).splitlines():
        name, _, data = line.partition(":")
        if name in wanted:
            result[name] = int(data.split()[0])
    return result


def _times(path: Path) -> dict[str, Cpu]:
    result = {}
    for line in _text(path).splitlines():
        if not line.startswith("cpu"):
            break
        name, *ticks = line.split()
        if not re.fullmatch(r"cpu[0-9]*", name) or len(ticks) < 8:
            continue
        scope = "machine" if name == "cpu" else f"core.{int(name[3:])}"
        # Guest ticks already contribute to user/nice. Wait and steal are not busy.
        user, nice, system, idle, wait, irq, soft, steal = map(int, ticks[:8])
        busy = user + nice + system + irq + soft
        result[scope] = Cpu(busy, busy + idle + wait + steal)
    return result


def _process(directory: Path) -> tuple[str, int, int, int]:
    # A comm can contain spaces, ')' and newlines. Never record it.
    text = _text(directory / "stat")
    if ")" not in text:
        raise ValueError("incomplete process counters")
    values = text.rsplit(")", 1)[1].split()  # State is field 3.
    return values[0], int(values[19]), int(values[11]) + int(values[12]), int(values[21])


def _target(directory: Path, pinned: Target | None, page: int) -> Target:
    if pinned and pinned.state != "ok":
        return pinned
    try:
        state, identity, ticks, pages = _process(directory)
        if state in ("Z", "X", "x"):
            return Target("exited")
        if pinned and identity != pinned.start:
            return Target("reused")
        try:
            io = _fields(directory / "io", {"rchar", "wchar"})
        except _FAILURES:
            io = {}
        after, start, _, _ = _process(directory)
        if identity != start:
            return Target("reused")
        if after in ("Z", "X", "x"):
            return Target("exited")
        return Target("ok", identity, ticks, pages * page if pages >= 0 else None,
                      io.get("rchar"), io.get("wchar"))
    except PermissionError:
        return Target("denied")
    except (FileNotFoundError, ProcessLookupError):
        return Target("exited")
    except _FAILURES:
        return Target("unavailable")


def _disks(proc: Path, sys: Path) -> dict[str, Disk]:
    disks = {}
    for line in _text(proc / "diskstats").splitlines():
        values = line.split()
        if len(values) < 14 or not re.fullmatch(r"[\w.-]+", values[2]):
            continue
        device = sys / "block" / values[2]
        if not (device / "device").exists():
            continue  # Partitions and software devices would double-count transfers.
        tag = f"disk.{int(values[0])}.{int(values[1])}"
        try:
            tag += f".{int(_text(device / 'diskseq'))}"
        except _FAILURES:
            pass  # Older kernels expose only major and minor device numbers.
        disks[tag] = Disk(int(values[5]) * 512, int(values[9]) * 512, int(values[12]))
    return disks


class LinuxReader:
    """Read /proc and sysfs without requiring packages, privileges or command output."""

    def __init__(self, pids: tuple[int, ...], proc: Path = Path("/proc"), sys: Path = Path("/sys")):
        self.proc = proc
        self.sys = sys
        self.page = os.sysconf("SC_PAGE_SIZE")
        self.pins = {pid: _target(proc / str(pid), None, self.page) for pid in pids}
        self.starts = {pid: item.start for pid, item in self.pins.items()}
        self.module_rates = []

    def read(self) -> Snapshot:
        """Preserve available channels when an unrelated file is missing or restricted."""
        issues = {}
        try:
            cpus = _times(self.proc / "stat")
        except _FAILURES:
            cpus = {}
        if "machine" not in cpus:
            issues["machine"] = "unavailable"
        cores = tuple(int(key.split(".")[1]) for key in cpus if key.startswith("core."))
        gauges = self._clocks(cores)
        if len(gauges) < len(cores):
            issues["cores"] = "partial"
        try:
            memory = _fields(self.proc / "meminfo", {"MemTotal", "MemAvailable"})
            available = memory["MemAvailable"]
            total = memory["MemTotal"]
            if total < available:
                raise ValueError("inconsistent memory counters")
            gauges.update({"machine/ram_total": total / 1024, "machine/ram": (total - available) / 1024})
        except _FAILURES:
            issues["ram"] = "unavailable"
        try:
            disks = _disks(self.proc, self.sys)
        except _FAILURES:
            disks = {}
        if not disks:
            issues["disk"] = "unavailable"
        targets = {}
        for pid, pinned in self.pins.items():
            target = _target(self.proc / str(pid), pinned, self.page)
            if target.state in ("exited", "reused"):
                self.pins[pid] = target
            targets[pid] = target
        return Snapshot(cpus, targets, gauges, disks, cores, issues)

    def _clocks(self, cores: tuple[int, ...]) -> dict[str, float]:
        gauges = {}
        for index in cores:
            path = self.sys / f"devices/system/cpu/cpu{index}/cpufreq/scaling_cur_freq"
            try:
                gauges[f"core.{index}/clock"] = int(_text(path)) / 1000
            except _FAILURES:
                continue
        return gauges
