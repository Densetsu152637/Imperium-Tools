"""Optional NVIDIA driver readings. Ordinals stay local to each driver interface."""

import ctypes as c
from contextlib import ExitStack

from .core import MIB
from .providers import Reading
from .windows import bind, system_dll

_U32 = c.c_uint32
_HANDLE = c.c_void_p
_MAX_DEVICES = 64
# NVIDIA nvapi_interface.h, public interface identifiers.
_INITIALIZE = 0x0150E828
_UNLOAD = 0xD22BDD7E
_ENUM_PHYSICAL_GPUS = 0xE5AC921F
_DYNAMIC_PSTATES = 0x60DED2ED


class _Util(c.Structure):
    _fields_ = [("present", _U32), ("percent", _U32)]


class PStates(c.Structure):
    """NV_GPU_DYNAMIC_PSTATES_INFO_EX v1. Native eight-domain, one-second readings."""

    _fields_ = [("version", _U32), ("flags", _U32), ("domains", _Util * 8)]


def domains(state: PStates) -> dict[str, float]:
    """Preserve GPU, frame buffer, video and bus activity as separate percentages."""
    if state.version != 0x10048 or c.sizeof(state) != 72:
        return {}
    return {
        name: state.domains[index].percent
        for index, name in enumerate(("gpu", "fb", "vid", "bus"))
        if state.domains[index].present & 1 and state.domains[index].percent <= 100
    }


class NvApi:
    """Use NVAPI's C calling convention with only the installed System32 DLL."""

    def __init__(self, stack: ExitStack):
        name = "nvapi64.dll" if c.sizeof(_HANDLE) == 8 else "nvapi.dll"
        self.dll = c.CDLL(name, winmode=0x00000800)
        query = bind(self.dll, "nvapi_QueryInterface", _HANDLE, _U32)

        def api(identifier, *args):
            address = query(identifier)
            if not address:
                raise OSError("NVAPI function unavailable")
            return c.CFUNCTYPE(c.c_int, *args)(address)

        initialize = api(_INITIALIZE)
        unload = api(_UNLOAD)
        enumerate_devices = api(_ENUM_PHYSICAL_GPUS, _HANDLE, _HANDLE)
        self.query = api(_DYNAMIC_PSTATES, _HANDLE, _HANDLE)
        if initialize() != 0:
            raise OSError("NVAPI initialization failed")
        stack.callback(unload)
        handles = (_HANDLE * _MAX_DEVICES)()
        count = _U32()
        if enumerate_devices(handles, c.byref(count)) != 0 or not 0 < count.value <= _MAX_DEVICES:
            raise OSError("no NVIDIA physical devices")
        self.handles = tuple(handles[:count.value])

    def read(self) -> Reading:
        """Query the original physical handles only. Never sum engine percentages."""
        values, issues = {}, {}
        for index, handle in enumerate(self.handles):
            state = PStates(version=c.sizeof(PStates) | (1 << 16))
            scope = f"nvapi.gpu.{index}"
            counters = domains(state) if handle and self.query(handle, c.byref(state)) == 0 else {}
            if len(counters) != 4:
                issues[scope] = "partial" if counters else "unavailable"
            values.update({f"{scope}/{name}": value for name, value in counters.items()})
        return Reading(values, issues)


class _Memory(c.Structure):
    _fields_ = [("total", c.c_uint64), ("free", c.c_uint64), ("used", c.c_uint64)]


class _Rates(c.Structure):
    _fields_ = [("gpu", _U32), ("memory", _U32)]


def _optional(dll: c.CDLL, name: str, *arguments: type):
    try:
        return bind(dll, name, c.c_int, _HANDLE, *arguments)
    except AttributeError:
        return None


class Nvml:
    """Read the installed driver directly, without starting any monitoring software."""

    def __init__(self, stack: ExitStack):
        self.dll = system_dll("nvml.dll")
        init = bind(self.dll, "nvmlInit_v2", c.c_int)
        shutdown = bind(self.dll, "nvmlShutdown", c.c_int)
        count_devices = bind(self.dll, "nvmlDeviceGetCount_v2", c.c_int, _HANDLE)
        device = bind(self.dll, "nvmlDeviceGetHandleByIndex_v2", c.c_int, _U32, _HANDLE)
        if init() != 0:
            raise OSError("NVML initialization failed")
        stack.callback(shutdown)
        count = _U32()
        if count_devices(c.byref(count)) != 0 or not 0 < count.value <= _MAX_DEVICES:
            raise OSError("no NVML devices")
        self.handles = []
        for index in range(count.value):
            handle = _HANDLE()
            ok = device(index, c.byref(handle)) == 0
            self.handles.append(handle.value if ok else None)
        self.clock = _optional(self.dll, "nvmlDeviceGetClockInfo", _U32, _HANDLE)
        self.power = _optional(self.dll, "nvmlDeviceGetPowerUsage", _HANDLE)
        self.memory = _optional(self.dll, "nvmlDeviceGetMemoryInfo", _HANDLE)
        self.util = _optional(self.dll, "nvmlDeviceGetUtilizationRates", _HANDLE)
        self.pcie = _optional(self.dll, "nvmlDeviceGetPcieThroughput", _U32, _HANDLE)
        self.video = {
            "encode": _optional(self.dll, "nvmlDeviceGetEncoderUtilization", _HANDLE, _HANDLE),
            "decode": _optional(self.dll, "nvmlDeviceGetDecoderUtilization", _HANDLE, _HANDLE),
        }

    def _device(self, handle: int) -> dict[str, float]:
        result = {}
        reading = _U32()
        for kind, name in ((0, "gpu_clock"), (2, "vram_clock")):
            if self.clock and self.clock(handle, kind, c.byref(reading)) == 0:
                result[name] = reading.value
        if self.power and self.power(handle, c.byref(reading)) == 0:
            result["gpu_power"] = reading.value / 1000
        memory = _Memory()
        if self.memory and self.memory(handle, c.byref(memory)) == 0 and memory.used <= memory.total:
            result["vram"] = memory.used / MIB
            result["vram_total"] = memory.total / MIB
        rates = _Rates()
        if self.util and self.util(handle, c.byref(rates)) == 0:
            if rates.gpu <= 100:
                result["gpu"] = rates.gpu
            if rates.memory <= 100:
                result["memory_active"] = rates.memory
        for name, query in self.video.items():
            period_us = _U32()
            if query and query(handle, c.byref(reading), c.byref(period_us)) == 0:
                if reading.value <= 100:
                    result[name] = reading.value
        for kind, name in enumerate(("pcie_tx", "pcie_rx")):
            if self.pcie and self.pcie(handle, kind, c.byref(reading)) == 0:
                result[name] = reading.value  # Driver reports KB/s.
        return result

    def read(self) -> Reading:
        """Keep successful sensor calls if another counter or device is unsupported."""
        values, issues = {}, {}
        for index, handle in enumerate(self.handles):
            scope = f"nvml.gpu.{index}"
            readings = self._device(handle) if handle else {}
            values.update({f"{scope}/{key}": value for key, value in readings.items()})
            if len(readings) < 11:
                issues[scope] = "partial" if readings else "unavailable"
        return Reading(values, issues)
