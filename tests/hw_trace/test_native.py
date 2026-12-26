"""Counter fixtures run on every platform, including hosts without native readers."""

import struct
import sys
import unittest
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "plugins/imperium-tools/tools"))

from hw_trace.core import Cpu, Disk
from hw_trace.linux import LinuxReader
from hw_trace.windows import WindowsTarget, module_rates


class WindowsFixtures(unittest.TestCase):
    def test_smbios_type_17_configured_rate_not_serial_or_current_clock(self):
        entry = bytearray(36)
        entry[0:2] = bytes([17, 34])
        struct.pack_into("<H", entry, 32, 4800)
        header = struct.pack("<4BI", 0, 3, 4, 0, len(entry))
        self.assertEqual(module_rates(header + entry), [4800])
        self.assertEqual(module_rates(header + entry[:-1]), [])
        entry[1] = 1
        self.assertEqual(module_rates(header + entry), [])

    def test_retained_handle_cannot_follow_reuse_or_exit_mid_sample(self):
        class Calls:
            def __init__(self):
                self.status = iter([258, 0])

            def wait(self, handle, delay):
                return next(self.status)

            def working(self, *args):
                return False

            def io(self, *args):
                return False

        with patch("hw_trace.windows._process_times", return_value=(12, 35)):
            self.assertEqual(WindowsTarget(Calls(), 7, 12, "ok").read().state, "exited")
            self.assertEqual(WindowsTarget(Calls(), 7, 11, "ok").read().state, "reused")
        self.assertEqual(WindowsTarget(Calls(), None, None, "denied").read().state, "denied")


class LinuxFixtures(unittest.TestCase):
    def test_bound_process_disks_and_guest_ticks(self):
        with TemporaryDirectory() as root, patch("hw_trace.linux.os.sysconf", return_value=4096, create=True):
            base = Path(root)
            (base / "stat").write_text("cpu 100 5 4 10 1 3 7 2 50 1\n")
            (base / "meminfo").write_text("MemTotal: 4096 kB\nMemAvailable: 1024 kB\n")
            (base / "diskstats").write_text(
                "8 0 sda 0 0 10 0 0 0 20 0 0 600 0\n8 1 sda1 0 0 1 0 0 0 5 0 0 1 0\n"
            )
            (base / "block/sda/device").mkdir(parents=True)
            (base / "4").mkdir()
            (base / "4/io").write_text("rchar: 12\nwchar: 23\n")
            stat = base / "4/stat"
            fields = "4 (a ) b) R " + "0 " * 10 + "30 12 " + "0 " * 6
            stat.write_text(fields + "445 0 9")
            reader = LinuxReader((4,), base, base)
            initial = reader.read()
            self.assertEqual(initial.cpus["machine"], Cpu(119, 132))
            self.assertEqual(initial.gauges["machine/ram"], 3)
            self.assertEqual(initial.disks, {"disk.8.0": Disk(5120, 10240, 600)})
            self.assertEqual(initial.targets[4].ticks, 42)
            self.assertEqual(initial.targets[4].resident, 9 * 4096)
            self.assertEqual(initial.targets[4].start, 445)
            stat.write_text(fields + "446 0 9")
            self.assertEqual(reader.read().targets[4].state, "reused")
            stat.write_text(fields + "445 0 9")
            self.assertEqual(reader.read().targets[4].state, "reused")
