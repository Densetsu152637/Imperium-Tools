"""Windows telemetry fixtures. No adapter, driver, monitor or test machine required."""

import ctypes as c
import sys
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "plugins/imperium-tools/tools"))

from hw_trace.nvidia import PStates, domains
from hw_trace.pdh import DiskPoint, disk_values, selected_values
from hw_trace.providers import windows_sources
from hw_trace.wddm import Node, Performance, adapter_values


class NativeSensorTests(unittest.TestCase):
    def test_only_rapl_package_contributes_watts_and_no_aggregate_clocks(self):
        counters = {
            "package": {"RAPL_Package0_PKG": 27500, "RAPL_Package1_PKG": 5000,
                        "RAPL_Package0_PP0": 19000, "RAPL_Package0_DRAM": 7000, "_Total": 90000},
            "clock": {"0,3": 4400, "0,_Total": 4200, "_Total": 3500},
        }
        self.assertEqual(selected_values(counters, set(), False), {})
        self.assertEqual(selected_values(counters, set(), True), {
            "package.0/cpu_power": 27.5, "package.1/cpu_power": 5, "node.0.core.3/clock": 4400
        })

    def test_process_engines_preserve_identity_and_adapter(self):
        device = "luid_0x00000000_0x000000ab_phys_0"
        instance = f"pid_11_{device}"
        counters = {
            "adapter": {device: 7 * 2**20},
            "process": {instance: 2**20, f"pid_9_{device}": 2**20},
            "engine": {
                f"{instance}_eng_4_engtype_VideoDecode": 30,
                f"{instance}_eng_5_engtype_VideoEncode": 60,
                f"pid_9_{device}_eng_4_engtype_VideoDecode": 50,
            },
        }
        self.assertEqual(selected_values(counters, {11}, True), {
            "gpu.0.171.0/vram": 7,
            "gpu.0.171.0/gpu": 80,
            "gpu.0.171.0.engine.4.videodecode/engine": 80,
            "gpu.0.171.0.engine.5.videoencode/engine": 60,
            "pid.11.gpu.0.171.0/vram": 1,
            "pid.11.gpu.0.171.0.engine.4.videodecode/engine": 30,
            "pid.11.gpu.0.171.0.engine.5.videoencode/engine": 60,
        })
        machine = selected_values(counters, set(), True)
        self.assertEqual(machine["gpu.0.171.0/gpu"], 80)
        self.assertFalse(any(key.startswith("pid.") for key in machine))
        self.assertNotIn("gpu.0.171.0/gpu", selected_values(counters, set(), False))

    def test_independent_disk_rates_idle_rounding_reset_and_hotplug(self):
        old = {0: DiskPoint("0 X:", 100, 50, None), 1: DiskPoint("1", 50, 40, None)}
        new = {0: DiskPoint("0 X:", 125, 25, 100.04), 1: DiskPoint("1", 100, 90, 12.5),
               2: DiskPoint("2", 200, 250, 20)}
        result = disk_values(new, old, 1.25)
        self.assertEqual(result.issues, {"disk.0": "reset", "disk.2": "topology"})
        self.assertEqual(result.values, {
            "disk.0/disk_read": 20, "disk.0/disk_busy": 0,
            "disk.1/disk_read": 40, "disk.1/disk_write": 40, "disk.1/disk_busy": 87.5,
        })

    def test_wddm_native_units_separate_from_driver_watts(self):
        self.assertEqual((c.sizeof(Node), c.sizeof(Performance)), (56, 64))
        self.assertEqual(adapter_values(Node(), Performance()), {})
        self.assertEqual(adapter_values(Node(hz=1_200_000_000),
                                        Performance(memory_hz=8_000_000_000, power=427)), {
            "node_clock": 1200, "vram_clock": 8000, "gpu_reference": 42.7,
        })

    def test_driver_domains_present_flag_and_version(self):
        data = bytearray(72)
        data[:4] = (0x10048).to_bytes(4, "little")
        for index, number in enumerate((11, 22, 33, 44)):
            data[8 + 8 * index] = 1
            data[12 + 8 * index] = number
        state = PStates.from_buffer_copy(data)
        self.assertEqual(domains(state), {"gpu": 11, "fb": 22, "vid": 33, "bus": 44})
        state.domains[1].present = 0
        state.domains[2].percent = 999
        self.assertEqual(domains(state), {"gpu": 11, "bus": 44})
        state.version = 0
        self.assertEqual(domains(state), {})

    def test_provider_cadence_and_driver_opt_out(self):
        complete = windows_sources(500, set, False)
        self.assertEqual({source.name: source.period_ms for source in complete},
                         {"pdh": 1000, "wddm": 500, "nvml": 500, "nvapi": 1000})
        self.assertEqual([s.name for s in windows_sources(500, set, True)], ["pdh", "wddm"])
