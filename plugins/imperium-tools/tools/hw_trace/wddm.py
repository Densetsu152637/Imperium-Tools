"""Read WDDM adapter telemetry through gdi32, without creating a graphics device."""

import ctypes as c
from contextlib import ExitStack

from .providers import Reading
from .windows import bind, system_dll

_U32, _U64, _PTR = c.c_uint32, c.c_uint64, c.c_void_p
_ADAPTER_TYPE = 15
_SOFTWARE_OR_INDIRECT = 4 | 64
_PHYSICAL_COUNT = 30
_NODE_PERFORMANCE = 61
_ADAPTER_PERFORMANCE = 62


class _Adapter(c.Structure):
    _fields_ = [("handle", _U32), ("low", _U32), ("high", _U32),
                ("sources", _U32), ("preferred", _U32)]


class _Adapters(c.Structure):
    _fields_ = [("count", _U32), ("data", _PTR)]


class _Query(c.Structure):
    _fields_ = [("handle", _U32), ("kind", _U32), ("data", _PTR), ("size", _U32)]


class Node(c.Structure):
    """D3DKMT_NODE_PERFDATA layout. Report node zero by its ordinal."""

    _fields_ = [("ordinal", _U32), ("physical", _U32), ("hz", _U64),
                ("maximums", _U64 * 2), ("voltage", _U32 * 3), ("latency", _U64)]


class Performance(c.Structure):
    """D3DKMT_ADAPTER_PERFDATA, with power expressed in tenths of a percent."""

    _fields_ = [("physical", _U32), ("memory_hz", _U64), ("maximums", _U64 * 2),
                ("memory_bytes", _U64), ("pcie_bytes", _U64), ("fan", _U32),
                ("power", _U32), ("temperature", _U32), ("override", c.c_ubyte)]


def adapter_values(node: Node | None, adapter: Performance | None) -> dict[str, float]:
    """Return measured clocks and driver reference power. Zero-filled fields are unknown."""
    result = {}
    if node and 0 < node.hz < 10**12:
        result["node_clock"] = node.hz / 1_000_000
    if adapter and 0 < adapter.memory_hz < 10**12:
        result["vram_clock"] = adapter.memory_hz / 1_000_000
    if adapter and 0 < adapter.power <= 10_000:
        result["gpu_reference"] = adapter.power / 10
    return result


def _close(function, handle: int) -> None:
    if function(c.byref(_U32(handle))) != 0:
        raise OSError("failed to close the WDDM adapter")


class WddmReader:
    """Hold each enumerated adapter for the capture and key by PDH-compatible LUID."""

    def __init__(self, stack: ExitStack):
        layouts = (_Adapter, _Adapters, _Query, Node, Performance)
        if tuple(map(c.sizeof, layouts)) != (20, 16, 24, 56, 64):
            raise OSError("unsupported WDDM ABI")
        dll = system_dll("gdi32.dll")
        get = bind(dll, "D3DKMTEnumAdapters2", c.c_int32, _PTR)
        close = bind(dll, "D3DKMTCloseAdapter", c.c_int32, _PTR)
        self.query = bind(dll, "D3DKMTQueryAdapterInfo", c.c_int32, _PTR)
        items = (_Adapter * 16)()
        request = _Adapters(len(items), c.addressof(items))
        status = get(c.byref(request))
        for handle in {item.handle for item in items if item.handle}:
            stack.callback(_close, close, handle)
        if status != 0 or not 0 < request.count <= len(items):
            raise OSError("WDDM adapters unavailable")
        self.devices = {}
        for item in items[:request.count]:
            if item.handle:
                kind = self._info(item.handle, _ADAPTER_TYPE, _U32())
                if kind is not None and not kind.value & _SOFTWARE_OR_INDIRECT:
                    self.devices.setdefault((item.high, item.low), item.handle)
        if not self.devices:
            raise OSError("no WDDM adapter handles")

    def _info(self, handle: int, kind: int, data):
        request = _Query(handle, kind, c.addressof(data), c.sizeof(data))
        return data if self.query(c.byref(request)) == 0 else None

    def read(self) -> Reading:
        """Keep distinct adapters separate, including potential display mirrors."""
        values, issues = {}, {}
        for (high, low), handle in self.devices.items():
            count = self._info(handle, _PHYSICAL_COUNT, _U32())
            physical_count = count.value if count and 1 <= count.value <= 16 else 1
            for index in range(physical_count):
                scope = f"gpu.{high}.{low}.{index}"
                node = self._info(handle, _NODE_PERFORMANCE, Node(physical=index))
                perf = self._info(handle, _ADAPTER_PERFORMANCE, Performance(physical=index))
                counters = adapter_values(node, perf)
                if len(counters) != 3:
                    issues[scope] = "partial" if counters else "unavailable"
                values.update({f"{scope}/{name}": value for name, value in counters.items()})
        return Reading(values, issues)
