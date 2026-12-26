"""Version 1 vocabulary. Metric identity includes the source and device scope."""

import re
from dataclasses import dataclass


@dataclass(frozen=True, slots=True)
class Metric:
    """Display semantics, including which host values describe a preceding interval."""

    title: str
    unit: str
    interval: bool = False


METRICS = {
    "cpu": Metric("CPU · share of capacity", "%", True),
    "ram": Metric("Physical memory · used / resident", "MiB"),
    "ram_total": Metric("Physical memory · total", "MiB"),
    "read": Metric("Process I/O · read", "B/s", True),
    "write": Metric("Process I/O · write", "B/s", True),
    "clock": Metric("CPU frequency", "MHz"),
    "reported_clock": Metric("Power manager · reported clock", "MHz"),
    "cpu_power": Metric("CPU package power", "W", True),
    "disk_busy": Metric("Physical disk · busy", "%", True),
    "disk_read": Metric("Physical disk · read", "B/s", True),
    "disk_write": Metric("Physical disk · write", "B/s", True),
    "vram": Metric("Dedicated GPU memory · used", "MiB"),
    "vram_total": Metric("Dedicated GPU memory · total", "MiB"),
    "engine": Metric("GPU engine activity", "%", True),
    "gpu": Metric("GPU activity", "%"),
    "gpu_clock": Metric("Graphics clock", "MHz"),
    "node_clock": Metric("GPU node 0 clock", "MHz"),
    "vram_clock": Metric("GPU memory clock", "MHz"),
    "gpu_reference": Metric("GPU draw · relative to reference", "% ref"),
    "gpu_power": Metric("GPU power", "W"),
    "fb": Metric("Frame buffer activity · FB", "%"),
    "vid": Metric("Video activity · VID", "%"),
    "bus": Metric("Bus activity · BUS", "%"),
    "memory_active": Metric("Device memory read/write activity", "%"),
    "encode": Metric("Video encoder", "%"),
    "decode": Metric("Video decoder", "%"),
    "pcie_tx": Metric("PCIe transmit", "KB/s"),
    "pcie_rx": Metric("PCIe receive", "KB/s"),
}
ADDITIVE = frozenset({"cpu", "ram", "read", "write", "vram"})
SOURCES = {
    "host": "Operating system",
    "pdh": "Windows performance counters",
    "wddm": "Windows graphics kernel",
    "nvapi": "NVIDIA NVAPI · 1 s window",
    "nvml": "NVIDIA NVML",
}
# Only trusted English labels and numeric device keys can reach the report.
_NUMBER = r"(?:0|[1-9][0-9]{0,19})"
_GPU = rf"gpu\.{_NUMBER}\.{_NUMBER}\.{_NUMBER}"
_PID = rf"pid\.{_NUMBER}"
_DISK = rf"disk\.{_NUMBER}(?:\.{_NUMBER}(?:\.{_NUMBER})?)?/disk_(?:read|write|busy)"
_SCOPES = {
    "host": re.compile(
        rf"machine/(?:cpu|ram|ram_total)|{_PID}/(?:cpu|ram|read|write)|"
        rf"core\.{_NUMBER}/(?:cpu|reported_clock|clock)|{_DISK}"
    ),
    "pdh": re.compile(
        rf"{_DISK}|node\.{_NUMBER}\.core\.{_NUMBER}/clock|package\.{_NUMBER}/cpu_power|"
        rf"(?:{_PID}\.)?{_GPU}/vram|{_GPU}/gpu|(?:{_PID}\.)?{_GPU}\.engine\.{_NUMBER}\.[a-z0-9_]{{1,24}}/engine"
    ),
    "wddm": re.compile(rf"{_GPU}/(?:node_clock|vram_clock|gpu_reference)"),
    "nvapi": re.compile(rf"nvapi\.gpu\.{_NUMBER}/(?:gpu|fb|vid|bus)"),
    "nvml": re.compile(
        rf"nvml\.gpu\.{_NUMBER}/(?:gpu|gpu_clock|vram_clock|gpu_power|vram|vram_total|"
        r"memory_active|encode|decode|pcie_rx|pcie_tx)"
    ),
}


def valid_channel(source: str, key: str, targets: dict[str, str | None]) -> bool:
    """Reject undeclared PIDs, unbound identities and source/metric substitutions."""
    if len(key) > 140 or not _SCOPES[source].fullmatch(key):
        return False
    scope, _ = key.split("/")
    if scope.startswith("pid."):
        return targets.get(scope.split(".")[1]) is not None
    return True
