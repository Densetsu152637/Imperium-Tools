"""Native Windows host counters. No WMI requests or child processes per tick."""

import ctypes as c
import struct
from collections.abc import Callable
from contextlib import ExitStack
from dataclasses import dataclass

from .core import MIB, Cpu, Snapshot, Target

_U32, _U64, _PTR = c.c_uint32, c.c_uint64, c.c_void_p
_SYNCHRONIZE_QUERY_LIMITED = 0x00101000
_WAIT_TIMEOUT = 258
_PROCESSOR_PERFORMANCE = 8
_PROCESSOR_POWER = 11
_RAW_SMBIOS = 0x52534D42


def system_dll(name: str) -> c.CDLL:
    """Load only system DLLs by basename. Never search the working directory."""
    return c.WinDLL(name, use_last_error=True, winmode=0x00000800)


def bind(dll: c.CDLL, name: str, result: type, *args: type):
    """Attach explicit ABI argument and return widths before calling a native function."""
    function = getattr(dll, name)
    function.restype = result
    function.argtypes = list(args)
    return function


class _Memory(c.Structure):
    _fields_ = [("length", _U32), ("load", _U32), ("total", _U64), ("available", _U64),
                ("other", _U64 * 5)]


class _WorkingSet(c.Structure):
    _fields_ = [("size", _U32), ("faults", _U32), ("peak", c.c_size_t),
                ("resident", c.c_size_t), ("other", c.c_size_t * 6)]


class _Performance(c.Structure):
    _fields_ = [("idle", _U64), ("kernel", _U64), ("user", _U64), ("dpc", _U64),
                ("interrupt", _U64), ("count", _U32)]


class _Clock(c.Structure):
    _fields_ = [("index", _U32), ("maximum", _U32), ("current", _U32),
                ("other", _U32 * 3)]


class _Calls:
    def __init__(self):
        kernel = system_dll("kernel32.dll")
        self.groups = bind(kernel, "GetActiveProcessorGroupCount", c.c_uint16)
        self.count = bind(kernel, "GetActiveProcessorCount", _U32, c.c_uint16)
        self.times = bind(kernel, "GetSystemTimes", c.c_int, _PTR, _PTR, _PTR)
        self.memory = bind(kernel, "GlobalMemoryStatusEx", c.c_int, _PTR)
        self.open = bind(kernel, "OpenProcess", _PTR, _U32, c.c_int, _U32)
        self.wait = bind(kernel, "WaitForSingleObject", _U32, _PTR, _U32)
        self.close = bind(kernel, "CloseHandle", c.c_int, _PTR)
        self.process = bind(kernel, "GetProcessTimes", c.c_int, _PTR, _PTR, _PTR, _PTR, _PTR)
        self.io = bind(kernel, "GetProcessIoCounters", c.c_int, _PTR, _PTR)
        self.working = bind(kernel, "K32GetProcessMemoryInfo", c.c_int, _PTR, _PTR, _U32)
        self.firmware = bind(kernel, "GetSystemFirmwareTable", _U32, _U32, _U32, _PTR, _U32)
        self.performance = bind(system_dll("ntdll.dll"), "NtQuerySystemInformation",
                                c.c_long, _U32, _PTR, _U32, _PTR)
        self.power = bind(system_dll("powrprof.dll"), "CallNtPowerInformation",
                          c.c_long, _U32, _PTR, _U32, _PTR, _U32)


def module_rates(data: bytes) -> list[int]:
    """Extract only configured transfers per second (MT/s) from SMBIOS type 17."""
    if len(data) < 8 or data[1:3] < b"\x03\x01":
        return []
    end = 8 + int.from_bytes(data[4:8], "little")
    if end > len(data):
        return []
    offset = 8
    rates = []
    while offset + 4 <= end:
        kind, size = data[offset:offset + 2]
        if kind == 127:
            break
        if size < 4 or offset + size > end:
            return []
        if kind == 17 and size >= 34:
            rate = struct.unpack_from("<H", data, offset + 32)[0]
            if rate == 0xFFFF and size >= 92:
                rate = struct.unpack_from("<I", data, offset + 88)[0]
            if 0 < rate < 0xFFFF:
                rates.append(rate)
        terminator = data.find(b"\0\0", offset + size, end)
        if terminator == -1 or len(rates) > 256:
            return []
        offset = terminator + 2
    return rates


def _firmware(calls: _Calls) -> list[int]:
    size = calls.firmware(_RAW_SMBIOS, 0, None, 0)
    if not 8 <= size <= 4 * MIB:
        return []
    buffer = c.create_string_buffer(size)
    if calls.firmware(_RAW_SMBIOS, 0, buffer, size) != size:
        return []
    return module_rates(buffer.raw)


def _process_times(calls: _Calls, handle: int) -> tuple[int, int] | None:
    start, end, kernel, user = _U64(), _U64(), _U64(), _U64()
    if not calls.process(handle, c.byref(start), c.byref(end), c.byref(kernel), c.byref(user)):
        return None
    return start.value, kernel.value + user.value


@dataclass(frozen=True, slots=True)
class WindowsTarget:
    """Retained process handle. A closed or signalled identity is never rebound by PID."""

    calls: _Calls
    handle: int | None
    start: int | None
    status: str

    def active(self) -> bool:
        """Check the retained identity before and after any PID-indexed GPU query."""
        return self.start is not None and self.calls.wait(self.handle, 0) == _WAIT_TIMEOUT

    def read(self) -> Target:
        """Return counters only while the original process is still alive."""
        if self.start is None:
            return Target(self.status)
        if not self.active():
            return Target("exited")
        times = _process_times(self.calls, self.handle)
        if times is None:
            return Target("unavailable")
        if times[0] != self.start:
            return Target("reused")
        memory = _WorkingSet(size=c.sizeof(_WorkingSet))
        io = (_U64 * 6)()
        has_ram = self.calls.working(self.handle, c.byref(memory), memory.size)
        has_io = self.calls.io(self.handle, io)
        if not self.active():
            return Target("exited")
        return Target("ok", self.start, times[1], memory.resident if has_ram else None,
                      io[3] if has_io else None, io[4] if has_io else None)


def _pin(calls: _Calls, pid: int, stack: ExitStack) -> WindowsTarget:
    handle = calls.open(_SYNCHRONIZE_QUERY_LIMITED, False, pid)
    if not handle:
        issue = "denied" if c.get_last_error() == 5 else "unavailable"
        return WindowsTarget(calls, None, None, issue)
    stack.callback(calls.close, handle)
    times = _process_times(calls, handle)
    return WindowsTarget(calls, handle, times[0] if times else None, "unavailable")


def pinned_processes(tokens: dict[str, str | None], stack: ExitStack) -> Callable[[], set[int]]:
    """Recheck creation tokens after opening fresh handles in the provider process."""
    calls = _Calls()
    pinned = {}
    for key, token in tokens.items():
        if token is None:
            continue
        pid = int(key)
        target = _pin(calls, pid, stack)
        if target.start is not None and str(target.start) == token:
            pinned[pid] = target
    return lambda: {pid for pid, target in pinned.items() if target.active()}


def _cpu_times(calls: _Calls, count: int) -> dict[str, Cpu]:
    if not 0 < count <= 64:
        return {}
    idle, kernel, user = _U64(), _U64(), _U64()
    result = {}
    if calls.times(c.byref(idle), c.byref(kernel), c.byref(user)):
        total = kernel.value + user.value  # Kernel time includes idle time.
        result["machine"] = Cpu(total - idle.value, total)
    cores = (_Performance * count)()
    written = _U32()
    status = calls.performance(_PROCESSOR_PERFORMANCE, cores, c.sizeof(cores), c.byref(written))
    if status == 0 and written.value == c.sizeof(cores):
        for index, core in enumerate(cores):
            total = core.kernel + core.user
            result[f"core.{index}"] = Cpu(total - core.idle, total)
    return result


def _clocks(calls: _Calls, count: int) -> dict[str, float]:
    if not 0 < count <= 64:
        return {}
    cores = (_Clock * count)()
    if calls.power(_PROCESSOR_POWER, None, 0, cores, c.sizeof(cores)) != 0:
        return {}
    if {core.index for core in cores} != set(range(count)):
        return {}
    return {f"core.{core.index}/reported_clock": core.current for core in cores if core.current}


class WindowsReader:
    """Read one processor group and fixed targets, using caller-owned handle cleanup."""

    def __init__(self, pids: tuple[int, ...], stack: ExitStack):
        self.calls = _Calls()
        self.targets = {pid: _pin(self.calls, pid, stack) for pid in pids}
        self.starts = {pid: value.start for pid, value in self.targets.items()}
        self.module_rates = _firmware(self.calls)

    def read(self) -> Snapshot:
        """Get current machine, logical processor and bound process counters."""
        calls = self.calls
        groups = calls.groups()
        count = calls.count(0xFFFF)
        # GetSystemTimes can be limited to the calling thread's processor group.
        covered = count if groups == 1 else 0
        cpus = _cpu_times(calls, covered)
        gauges = _clocks(calls, covered)
        issues = {}
        if groups != 1:
            issues["machine"] = "groups"
        elif "machine" not in cpus:
            issues["machine"] = "unavailable"
        if len(cpus) <= 1 or not gauges:
            issues["cores"] = "partial"
        memory = _Memory(length=c.sizeof(_Memory))
        if calls.memory(c.byref(memory)) and memory.available <= memory.total:
            gauges["machine/ram"] = (memory.total - memory.available) / MIB
            gauges["machine/ram_total"] = memory.total / MIB
        else:
            issues["ram"] = "unavailable"
        targets = {pid: value.read() for pid, value in self.targets.items()}
        return Snapshot(cpus, targets, gauges, topology=(groups, count), issues=issues)
