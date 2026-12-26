"""Adversarial trace, scope, disk generation and native counter array regressions."""

import ctypes as c
import io
import sys
import unittest
from dataclasses import asdict
from pathlib import Path, PureWindowsPath
from unittest.mock import Mock, patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "plugins/imperium-tools/tools"))

from hw_trace.core import Cpu, Plan, Snapshot, Target
from hw_trace.paths import check_windows
from hw_trace.pdh import (
    DiskHistory, DiskPoint, PdhReader, _FormattedItem, _MORE_DATA, _RawItem, _array,
)
from hw_trace.schedule import Clock, Sample, samples
from hw_trace.storage import Header, SCHEMA, read_trace, write_record


def reopen(*rows, status=None):
    data = io.BytesIO()
    header = Header("win32", "2026-06-01T00:00:00+00:00", 2500,
                    {"host": 500, "pdh": 1000}, {"8": "20", "9": "21"}, [])
    write_record(data, {"schema": SCHEMA, **asdict(header)})
    for row in rows:
        write_record(data, asdict(row))
    if status is not None:
        write_record(data, {"end": status})
    data.seek(0)
    return read_trace(data)


class IdentityTests(unittest.TestCase):
    def test_terminal_pid_observation_across_arrival_orders(self):
        early = Sample("pdh", 0, 0.8, 0, {"pid.8.gpu.0.1.0/vram": 1}, {})
        late = Sample("pdh", 1, 1.1, 0, {"pid.8.gpu.0.1.0/vram": 2}, {})
        resumed = Sample("host", 3, 1.5, 0, {"pid.8/ram": 3}, {})
        for reason in ("exited", "reused"):
            end = Sample("host", 2, 1, 0, {}, {"pid.8": reason})
            self.assertEqual(reopen(end, early).samples, [end, early])
            for order in ((late, end), (end, late), (end, resumed)):
                with self.assertRaisesRegex(ValueError, "identity loss"):
                    reopen(*order)

    def test_gpu_read_during_host_exit_check_survives_either_arrival_order(self):
        end = Sample("host", 2, 1, .040, {}, {"pid.8": "exited"})
        early = Sample("pdh", 1, 1.010, .005, {"pid.8.gpu.0.1.0/vram": 5}, {})
        late = Sample("pdh", 1, 1.041, .005, {"pid.8.gpu.0.1.0/vram": 6}, {})
        for order in ((early, end), (end, early)):
            self.assertEqual(reopen(*order).samples, list(order))
        for order in ((late, end), (end, late)):
            with self.assertRaisesRegex(ValueError, "identity loss"):
                reopen(*order)

    def test_saved_source_deadline_and_stale_endpoint_match_live_capture(self):
        final = Sample("host", 5, 2.5, .01, {"machine/ram": 100}, {})
        on_time = Sample("pdh", 2, 2.5, .1, {"gpu.0.1.0/vram": 2}, {})
        late = Sample("pdh", 3, 3.1, .1, {"gpu.0.1.0/vram": 2}, {})
        self.assertEqual(reopen(final, on_time, status="complete").status, "complete")
        with self.assertRaisesRegex(ValueError, "capture deadline"):
            reopen(final, late, status="complete")
        stale = Sample("host", 5, 2.5, .6, {}, {"host": "stale"})
        self.assertEqual(reopen(stale, status="complete").status, "missed")

    def test_impossible_process_cpu_is_suppressed_live_and_rejected_on_disk(self):
        raw = Sample("host", 1, .5, 0, {"pid.8/cpu": 80, "pid.9/cpu": 80}, {})
        with self.assertRaisesRegex(ValueError, "capacity"):
            reopen(raw)
        reader = Mock()
        reader.read.side_effect = [
            Snapshot({"machine": Cpu(0, 0)}, {8: Target("ok", 20, 0), 9: Target("ok", 21, 0)}),
            Snapshot({"machine": Cpu(95, 100)}, {8: Target("ok", 20, 80), 9: Target("ok", 21, 80)}),
        ]
        now = [0]
        clock = Clock(lambda: now[0], lambda delay: now.__setitem__(0, now[0] + delay))
        _, row = samples(Plan(500, (8, 9)), reader, clock, 0)
        self.assertEqual(row.values, {"machine/cpu": 95})
        self.assertEqual(row.issues, {"cpu": "capacity"})
        self.assertEqual(reopen(row).samples, [row])

    def test_windows_local_drive_and_redirects_use_no_real_path(self):
        root = PureWindowsPath("T:/private/captures/out.jsonl")
        for kind in (0, 1, 4, 5):
            with self.assertRaises(ValueError):
                check_windows(root, lambda path: kind, lambda _: self.fail("must check drive first"))
        for redirect in (root.parent, root):
            with self.assertRaises(ValueError):
                check_windows(root, lambda _: 3, lambda path: path == redirect)
        check_windows(root, lambda _: 3, lambda _: False)
        with self.assertRaises(ValueError):
            check_windows(PureWindowsPath("//example/share/file"), lambda _: 3, lambda _: False)

    def test_replaced_and_reattached_disks_never_resume_old_series(self):
        history = DiskHistory()

        def next_read(instance, count):
            return history.update({1: DiskPoint(instance, count, count, 80)}, 1)

        self.assertEqual(next_read("1 A:", 100).values, {})
        self.assertEqual(next_read("1 A:", 200).values["disk.1/disk_read"], 100)
        self.assertEqual(next_read("1 B:", 300).values, {})
        self.assertEqual(next_read("1 B:", 500).values["disk.1.1/disk_read"], 200)
        history.update({}, 1)
        self.assertEqual(next_read("1 B:", 600).values, {})
        self.assertEqual(next_read("1 B:", 650).values["disk.1.2/disk_read"], 50)


def _fake_array(item, number, *, invalid_pointer=False, changed_size=False):
    def query(*args):
        size_pointer, count_pointer, buffer = args[-3:]
        size = c.cast(size_pointer, c.POINTER(c.c_uint32))
        count = c.cast(count_pointer, c.POINTER(c.c_uint32))
        size[0] = 256
        count[0] = 1
        if buffer is None:
            return _MORE_DATA
        if changed_size:
            size[0] = 512
            return _MORE_DATA
        row = item.from_buffer(buffer)
        row.name = 1 if invalid_pointer else c.addressof(buffer) + c.sizeof(item)
        if not invalid_pointer:
            c.memmove(row.name, "2 X:\0".encode("utf-16-le"), 10)
        row.value.number = number
        return 0

    return query


class PdhTests(unittest.TestCase):
    def test_raw_and_formatted_arrays_bound_count_size_and_pointers(self):
        for item, raw in ((_RawItem, True), (_FormattedItem, False)):
            self.assertEqual(_array(_fake_array(item, 70), 1, raw), {"2 X:": 70})
            self.assertEqual(_array(_fake_array(item, 70, invalid_pointer=True), 1, raw), {})
            self.assertEqual(_array(_fake_array(item, 70, changed_size=True), 1, raw), {})
            self.assertEqual(_array(lambda *args: 1, 1, raw), {})

    def test_varying_collection_delay_drives_disk_rates_and_provider_storage(self):
        reader = PdhReader.__new__(PdhReader)
        reader.active = set
        reader.collect = lambda _: 0
        reader.query = reader.raw = reader.formatted = None
        reader.handles = {"read": "read", "adapter": "adapter"}
        reader.last = None
        reader.disks = DiskHistory()
        devices = {"luid_0x0_0xA_phys_0": 2**20, "luid_0x0_0xB_phys_0": 2**21}
        arrays = [{"1": 100}, devices, {"1": 325}, devices]
        with patch("hw_trace.pdh.monotonic", side_effect=[0, .1, 1, 1.35]), \
                patch("hw_trace.pdh._array", side_effect=arrays):
            baseline, result = reader.read(), reader.read()
        self.assertAlmostEqual(result.observed - baseline.observed, 1.125)
        self.assertAlmostEqual(result.values["disk.1/disk_read"], 200)
        self.assertEqual(result.values["gpu.0.10.0/vram"], 1)
        self.assertEqual(result.values["gpu.0.11.0/vram"], 2)
        event = Sample("pdh", 1, result.observed, .35, result.values, result.issues)
        trace = reopen(Sample("host", 0, 0, 0, {}, {}), event)
        self.assertEqual(trace.samples[-1], event)
