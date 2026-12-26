"""Capture contracts and adjacent-counter arithmetic, independent of the OS."""

from math import fsum
from dataclasses import dataclass, field
from typing import Protocol

MIB = 1024**2
MAX_ROWS = 36_001
MAX_PIDS = 16
CPU_TOLERANCE = 0.000001  # Floating-point percentage points.


def within_capacity(values: dict[str, float]) -> bool:
    """Only the PID shares in the same observation may consume machine capacity."""
    total = fsum(value for key, value in values.items() if key.startswith("pid.") and key.endswith("/cpu"))
    return total <= 100 + CPU_TOLERANCE


@dataclass(frozen=True, slots=True)
class Reading:
    """Sensor values, scoped issues and optional monotonic acquisition time."""

    values: dict[str, float]
    issues: dict[str, str] = field(default_factory=dict)
    observed: float | None = None


@dataclass(frozen=True, slots=True)
class Plan:
    """Finite capture schedule. Slot zero is the baseline for interval rates."""

    duration_ms: int
    pids: tuple[int, ...] = ()
    interval_ms: int = 500

    def __post_init__(self) -> None:
        if type(self.interval_ms) is not int or not 100 <= self.interval_ms <= 60_000:
            raise ValueError("interval must be 100–60000 ms")
        if type(self.duration_ms) is not int or not self.interval_ms <= self.duration_ms <= 86_400_000:
            raise ValueError("duration must span at least one interval and at most 24 hours")
        if self.last_slot >= MAX_ROWS:
            raise ValueError("increase interval or reduce duration to at most 36000 intervals")
        if any(type(pid) is not int or not 1 <= pid <= 0xFFFFFFFF for pid in self.pids):
            raise ValueError("PID must be a positive 32-bit integer")
        if len(self.pids) > MAX_PIDS or len(set(self.pids)) != len(self.pids):
            raise ValueError("specify at most 16 distinct PIDs")

    @property
    def last_slot(self) -> int:
        """Include the exact duration even when the final interval is shorter."""
        return (self.duration_ms + self.interval_ms - 1) // self.interval_ms


@dataclass(frozen=True, slots=True)
class Cpu:
    """Cumulative busy and capacity ticks in the same units as process CPU."""

    busy: int
    total: int


@dataclass(frozen=True, slots=True)
class Target:
    """One process bound by start token. Unavailable counters remain absent."""

    state: str
    start: int | None = None
    ticks: int | None = None
    resident: int | None = None
    read: int | None = None
    write: int | None = None


@dataclass(frozen=True, slots=True)
class Disk:
    """Cumulative bytes and device busy milliseconds for one physical disk."""

    read: int
    write: int
    busy_ms: int


@dataclass(frozen=True, slots=True)
class Snapshot:
    """Raw host counters and instantaneous readings for one observation."""

    cpus: dict[str, Cpu]
    targets: dict[int, Target]
    gauges: dict[str, float] = field(default_factory=dict)
    disks: dict[str, Disk] = field(default_factory=dict)
    topology: tuple[int, ...] = ()
    issues: dict[str, str] = field(default_factory=dict)


class Reader(Protocol):
    """A foreground reader owns the lifetime of each requested process identity."""

    def read(self) -> Snapshot:
        """Return only the machine and bound targets, including per-target states."""
        ...


@dataclass(frozen=True, slots=True)
class Observation:
    """An actual sample offset and its scheduled index, including missed slots."""

    slot: int
    elapsed: float
    data: Snapshot


def delta(now: int | None, before: int | None) -> int | None:
    """Subtract cumulative counters only across known, nondecreasing values."""
    if before is None or now is None or before < 0 or now < before:
        return None
    return now - before


def _capacity(cpu: Cpu, prior: Cpu | None) -> int | None:
    if prior is None:
        return None
    total = delta(cpu.total, prior.total)
    busy = delta(cpu.busy, prior.busy)
    return total if total and busy is not None and busy <= total else None


def _process_rates(
    current: Target, previous: Target | None, capacity: int | None, seconds: float
) -> dict[str, float]:
    if previous is None or current.start is None or previous.start != current.start:
        return {}
    if current.state != "ok" or previous.state != "ok":
        return {}
    result = {}
    used = delta(current.ticks, previous.ticks)
    if capacity and used is not None and used <= capacity:
        result["cpu"] = 100 * used / capacity
    for name in ("read", "write"):
        count = delta(getattr(current, name), getattr(previous, name))
        if count is not None:
            result[name] = count / seconds
    return result


def _disk_rates(current: Disk, previous: Disk | None, seconds: float) -> dict[str, float]:
    if previous is None:
        return {}
    result = {}
    for name in ("read", "write"):
        count = delta(getattr(current, name), getattr(previous, name))
        if count is not None:
            result[f"disk_{name}"] = count / seconds
    busy = delta(current.busy_ms, previous.busy_ms)
    if busy is not None:
        # Kernel tick granularity can round an interval up by a few milliseconds.
        result["disk_busy"] = min(100.0, busy / (10 * seconds))
    return result


def measure(now: Observation, before: Observation | None) -> dict[str, float]:
    """Derive host and PID readings. Dropped intervals and topology changes break rates."""
    data = now.data
    values = dict(data.gauges)
    for pid, target in data.targets.items():
        if target.state == "ok" and target.resident is not None:
            values[f"pid.{pid}/ram"] = target.resident / MIB

    if before is None or now.slot != before.slot + 1 or now.elapsed <= before.elapsed:
        return values
    seconds = now.elapsed - before.elapsed
    prior = before.data
    capacity = None
    if data.topology == prior.topology and data.cpus.keys() == prior.cpus.keys():
        for scope, cpu in data.cpus.items():
            old = prior.cpus[scope]
            total = _capacity(cpu, old)
            if total:
                values[f"{scope}/cpu"] = 100 * (cpu.busy - old.busy) / total
            if scope == "machine":
                capacity = total
    for pid, target in data.targets.items():
        rates = _process_rates(target, prior.targets.get(pid), capacity, seconds)
        values.update({f"pid.{pid}/{key}": value for key, value in rates.items()})
    for scope, disk in data.disks.items():
        rates = _disk_rates(disk, prior.disks.get(scope), seconds)
        values.update({f"{scope}/{key}": value for key, value in rates.items()})
    return values
