"""Windows PDH counters. Keep a persistent English query and discard aggregate instances."""

import ctypes as c
import math
import re
from collections.abc import Callable
from contextlib import ExitStack
from dataclasses import dataclass
from time import monotonic

from .core import MIB, delta
from .core import Reading
from .windows import bind, system_dll

_U32, _PTR = c.c_uint32, c.c_void_p
_MORE_DATA = 0x800007D2
_DOUBLE_UNCAPPED = 0x00000200 | 0x00008000
_COUNTERS = {
    "idle": r"\PhysicalDisk(*)\% Idle Time",
    "read": r"\PhysicalDisk(*)\Disk Read Bytes/sec",
    "write": r"\PhysicalDisk(*)\Disk Write Bytes/sec",
    "clock": r"\Processor Information(*)\Actual Frequency",
    "package": r"\Energy Meter(*)\Power",
    "adapter": r"\GPU Adapter Memory(*)\Dedicated Usage",
    "process": r"\GPU Process Memory(*)\Dedicated Usage",
    "engine": r"\GPU Engine(*)\Utilization Percentage",
}
_GPU = re.compile(
    r"(?:pid_(\d+)_)?luid_0x([a-f0-9]{1,8})_0x([a-f0-9]{1,8})_phys_(\d+)"
    r"(?:_eng_(\d+)_engtype_([a-z0-9_]+))?", re.ASCII
)
_ENGINE_NAMES = {
    "3d", "copy", "videoencode", "videodecode", "videoprocessing", "compute",
    "compute_0", "compute_1", "overlay", "security", "graphics",
}


class _Formatted(c.Structure):
    _fields_ = [("status", _U32), ("number", c.c_double)]


class _Raw(c.Structure):
    _fields_ = [("status", _U32), ("when", _U32 * 2), ("number", c.c_int64),
                ("second", c.c_int64), ("multiple", _U32)]


class _FormattedItem(c.Structure):
    _fields_ = [("name", _PTR), ("value", _Formatted)]


class _RawItem(c.Structure):
    _fields_ = [("name", _PTR), ("value", _Raw)]


def _array(query, counter: int, raw: bool) -> dict[str, float | int]:
    size, count = _U32(), _U32()
    args = (counter,) if raw else (counter, _DOUBLE_UNCAPPED)
    pointers = (c.byref(size), c.byref(count))
    status = query(*args, *pointers, None)
    if status != _MORE_DATA or not 0 < size.value <= 8 * MIB:
        return {}
    capacity = size.value
    buffer = c.create_string_buffer(capacity)
    if query(*args, *pointers, buffer) != 0:
        return {}  # Instances may change between size and data calls.
    item = _RawItem if raw else _FormattedItem
    if count.value > 32768 or count.value * c.sizeof(item) > size.value or size.value > capacity:
        return {}
    result = {}
    base = c.addressof(buffer)
    for row in (item * count.value).from_buffer(buffer):
        if row.value.status not in (0, 1) or not row.name:
            continue
        # A malformed instance pointer must never dereference arbitrary memory.
        remaining = base + size.value - row.name
        if row.name < base or remaining < 2 or row.name % 2:
            continue
        data = c.string_at(row.name, min(remaining, 1024))
        end = next((i for i in range(0, len(data) - 1, 2) if data[i:i + 2] == b"\0\0"), None)
        if end is None:
            continue
        name = data[:end].decode("utf-16-le", errors="replace")
        value = row.value.number
        if math.isfinite(value) and value >= 0:
            result[name] = value
    return result


def gpu_key(kind: str, instance: str, active: set[int] | None) -> str | None:
    """Parse only authenticated numeric targets, local adapter IDs and engine classes."""
    match = _GPU.fullmatch(instance.lower())
    if not match:
        return None
    pid, high, low, physical, index, engine = match.groups()
    adapter = f"gpu.{int(high, 16)}.{int(low, 16)}.{int(physical)}"
    if kind == "adapter":
        return f"{adapter}/vram" if pid is None and index is None else None
    if pid is None or (active is not None and int(pid) not in active):
        return None
    scope = f"pid.{int(pid)}.{adapter}" if active is not None else adapter
    if kind == "process" and index is None:
        return f"{scope}/vram"
    if kind != "engine" or not engine:
        return None
    label = engine if engine in _ENGINE_NAMES else "other"
    return f"{scope}.engine.{int(index)}.{label}/engine"


def _extract(kind: str, instance: str, number: float, active: set[int]) -> tuple[str, float] | None:
    if kind == "clock":
        # Processor Information labels logical processors by NUMA node and index.
        match = re.fullmatch(r"([0-9]+),([0-9]+)", instance)
        if match and number > 0:
            return f"node.{match[1]}.core.{match[2]}/clock", number
    elif kind == "package":
        match = re.fullmatch(r"rapl_package([0-9]+)_pkg", instance.lower())
        if match:
            return f"package.{match[1]}/cpu_power", number / 1000
    else:
        key = gpu_key(kind, instance, active)
        if key is not None:
            if kind != "engine":
                return key, number / MIB
            if number <= 100.1:
                return key, min(100.0, number)
    return None


def _engines(counts: dict[str, float]) -> dict[str, float]:
    # PDH partitions one engine's running time among its processes. Reduce only
    # within that engine, then use the busiest engine (never add engines).
    totals = {}
    for instance, value in counts.items():
        key = gpu_key("engine", instance, None)
        if key:
            totals[key] = totals.get(key, 0.0) + value
    values, invalid = {}, set()
    for key, value in totals.items():
        adapter = key.partition(".engine.")[0] + "/gpu"
        if value > 100.5:
            invalid.add(adapter)
            continue
        values[key] = min(100.0, value)
        values[adapter] = max(values.get(adapter, 0.0), values[key])
    return {key: value for key, value in values.items() if key not in invalid}


def selected_values(
    counts: dict[str, dict[str, float]], active: set[int], adjacent: bool
) -> dict[str, float]:
    """Discard unknown, aggregate, duplicate and stale device/PID readings."""
    values = _engines(counts.get("engine", {})) if adjacent else {}
    duplicates = set()
    for kind in ("clock", "package", "adapter", "process", "engine"):
        if not adjacent and kind in ("package", "engine", "clock"):
            continue
        for name, number in counts.get(kind, {}).items():
            pair = _extract(kind, name, number, active)
            if pair:
                key, reading = pair
                if key in values:
                    duplicates.add(key)
                values[key] = reading
    return {key: value for key, value in values.items() if key not in duplicates}


@dataclass(frozen=True, slots=True)
class DiskPoint:
    """PDH physical device instance and cumulative bytes, retained for one interval."""

    instance: str
    read: int | None
    write: int | None
    idle: float | None


def _disks(counts: dict[str, dict[str, float]]) -> dict[int, DiskPoint]:
    idle, read, write = (counts.get(key, {}) for key in ("idle", "read", "write"))
    result = {}
    duplicate = set()
    for instance in idle.keys() | read.keys() | write.keys():
        match = re.fullmatch(r"([0-9]+)(?: .*)?", instance)
        if match:
            index = int(match[1])
            if index in result:
                duplicate.add(index)
            result[index] = DiskPoint(instance, read.get(instance), write.get(instance), idle.get(instance))
    return {index: point for index, point in result.items() if index not in duplicate}


class DiskHistory:
    """Split reused disk numbers into generations, without persisting drive labels."""

    def __init__(self):
        self.previous = {}
        self.generations = {}

    def update(self, current: dict[int, DiskPoint], elapsed: float) -> Reading:
        """A disappeared or relabelled drive always starts with a new baseline."""
        for index, disk in current.items():
            old = self.previous.get(index)
            if old is None or old.instance != disk.instance:
                self.generations[index] = self.generations.get(index, -1) + 1
        reading = disk_values(current, self.previous, elapsed, self.generations)
        self.previous = current
        return reading


def disk_values(
    current: dict[int, DiskPoint], before: dict[int, DiskPoint], elapsed: float,
    generations: dict[int, int] | None = None,
) -> Reading:
    """Use monotonic elapsed time for byte rates and the provider's idle timer for busy."""
    values, issues = {}, {}
    if elapsed <= 0:
        return Reading({}, {"disk": "baseline"})
    for index, point in current.items():
        old = before.get(index)
        generation = (generations or {}).get(index, 0)
        scope = f"disk.{index}" + (f".{generation}" if generation else "")
        if old is None or point.instance != old.instance:
            issues[scope] = "topology"
            continue
        for kind in ("read", "write"):
            change = delta(getattr(point, kind), getattr(old, kind))
            if change is None:
                issues[scope] = "reset"
            else:
                values[f"{scope}/disk_{kind}"] = change / elapsed
        # Windows timers can round past idle by a fraction of one percent.
        if point.idle is not None and 0 <= point.idle <= 100.5:
            values[f"{scope}/disk_busy"] = max(0, 100 - point.idle)
        else:
            issues[scope] = "partial"
    if not current:
        issues["disk"] = "unavailable"
    return Reading(values, issues)


class PdhReader:
    """Own a long-lived PDH query. Only selected PIDs survive a collection call."""

    def __init__(self, stack: ExitStack, active: Callable[[], set[int]]):
        dll = system_dll("pdh.dll")
        open_query = bind(dll, "PdhOpenQueryW", _U32, c.c_wchar_p, c.c_size_t, _PTR)
        close = bind(dll, "PdhCloseQuery", _U32, _PTR)
        add = bind(dll, "PdhAddEnglishCounterW", _U32, _PTR, c.c_wchar_p, c.c_size_t, _PTR)
        self.collect = bind(dll, "PdhCollectQueryData", _U32, _PTR)
        self.raw = bind(dll, "PdhGetRawCounterArrayW", _U32, _PTR, _PTR, _PTR, _PTR)
        self.formatted = bind(dll, "PdhGetFormattedCounterArrayW", _U32,
                              _PTR, _U32, _PTR, _PTR, _PTR)
        self.query = _PTR()
        if open_query(None, 0, c.byref(self.query)) != 0:
            raise OSError("PDH query unavailable")
        stack.callback(close, self.query)
        self.active = active
        self.handles = {}
        for key, path in _COUNTERS.items():
            if key == "process" and not active():
                continue
            handle = _PTR()
            if add(self.query, path, 0, c.byref(handle)) == 0:
                self.handles[key] = handle
        self.disks = DiskHistory()
        self.last = None

    def read(self) -> Reading:
        """Observe a fresh PDH interval and bracket numeric PID matching by live handles."""
        active = self.active()
        began = monotonic()
        if self.collect(self.query) != 0:
            self.disks.update({}, 0)
            self.last = None
            return Reading({}, {"pdh": "unavailable"})
        collected = (began + monotonic()) / 2
        elapsed = collected - self.last if self.last is not None else 0
        counts = {}
        for key, handle in self.handles.items():
            raw = key in ("read", "write")
            counts[key] = _array(self.raw if raw else self.formatted, handle, raw)
        values = selected_values(counts, active & self.active(), elapsed > 0)
        current = _disks(counts)
        disk = self.disks.update(current, elapsed)
        self.last = collected
        return Reading({**values, **disk.values}, disk.issues, collected)
