"""Deterministic cadence and common-denominator regressions."""

import unittest
from pathlib import Path
from unittest.mock import patch
import sys

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "plugins/imperium-tools/tools"))

from hw_trace.core import MIB, Cpu, Disk, Observation, Plan, Snapshot, Target, measure
from hw_trace.schedule import Clock, samples


class FakeReader:
    def __init__(self, delays):
        self.time = 0
        self.delays = iter(delays)

    def wait(self, delay):
        self.time += delay

    def read(self):
        tick = int(self.time * 1000)
        self.wait(next(self.delays))
        return Snapshot(
            {"machine": Cpu(tick, 4 * tick)},
            {9: Target("ok", 31, tick, MIB, tick, tick)},
        )


class SamplingTests(unittest.TestCase):
    def test_late_observation_uses_actual_time_and_whole_machine_capacity(self):
        reader = FakeReader([0, 0, 0])
        clock = Clock(lambda: reader.time, lambda delay: reader.wait(delay + 0.25))
        baseline, point, tail = samples(Plan(1000, (9,)), reader, clock, 0)
        self.assertEqual(tail.slot, 2)
        self.assertEqual(baseline.values, {"pid.9/ram": 1})
        self.assertEqual(point.elapsed, 0.75)
        self.assertEqual(point.values["machine/cpu"], 25)
        self.assertEqual(point.values["pid.9/cpu"], 25)
        self.assertEqual(point.values["pid.9/read"], 1000)

    def test_slow_read_skips_deadlines_and_rates_recover(self):
        reader = FakeReader([1.2, 0, 0])
        clock = Clock(lambda: reader.time, reader.wait)
        rows = list(samples(Plan(2000, (9,)), reader, clock, 0))
        self.assertEqual([row.slot for row in rows], [0, 3, 4])
        self.assertEqual(rows[0].span, 1.2)
        self.assertEqual(rows[0].issues["host"], "stale")
        self.assertFalse(rows[0].values)
        self.assertEqual(rows[1].issues["schedule"], "missed")
        self.assertEqual(rows[1].values, {"pid.9/ram": 1})
        self.assertEqual(rows[2].values["pid.9/cpu"], 25)

    def test_resets_missing_identity_and_unusable_capacity(self):
        before = Snapshot(
            {"machine": Cpu(30, 50)},
            {9: Target("ok", 30, 12, MIB, 500, 100)},
            disks={"disk.0": Disk(500, 100, 200)},
        )
        data = Snapshot(
            {"machine": Cpu(20, 80)},
            {9: Target("ok", 30, 14, MIB, 100, 110)},
            disks={"disk.0": Disk(100, 110, 400)},
        )
        old = Observation(0, 0, before)
        point = Observation(1, 0.5, data)
        self.assertEqual(
            measure(point, old),
            {"pid.9/ram": 1, "pid.9/write": 20, "disk.0/disk_busy": 40, "disk.0/disk_write": 20},
        )
        self.assertEqual(measure(Observation(1, 0, data), old), {"pid.9/ram": 1})
        for target in (Target("denied"), Target("exited"), Target("reused"), Target("ok", 42, 20)):
            current = Snapshot({"machine": Cpu(50, 80)}, {9: target})
            self.assertEqual(set(measure(Observation(1, 1, current), old)), {"machine/cpu"})

    def test_wall_clock_changes_do_not_perturb_elapsed_time_or_cpu(self):
        reader = FakeReader([0, 0, 0])
        clock = Clock(lambda: reader.time, reader.wait)
        with patch("time.time", side_effect=[86400, 0, -86400]):
            rows = list(samples(Plan(1000, (9,)), reader, clock, 0))
        self.assertEqual([r.elapsed for r in rows], [0, 0.5, 1])
        self.assertEqual([r.values["pid.9/cpu"] for r in rows[1:]], [25, 25])

    def test_topology_change_requires_a_new_baseline(self):
        initial = Snapshot({"machine": Cpu(0, 0)}, {}, topology=(1, 2))
        changed = Snapshot({"machine": Cpu(4, 8)}, {}, topology=(1, 4))
        final = Snapshot({"machine": Cpu(10, 16)}, {}, topology=(1, 4))
        self.assertEqual(measure(Observation(1, 1, changed), Observation(0, 0, initial)), {})
        self.assertEqual(measure(Observation(2, 2, final), Observation(1, 1, changed)),
                         {"machine/cpu": 75})

    def test_incomplete_final_interval_lands_on_duration_and_uses_actual_delta(self):
        reader = FakeReader([0, 0, 0])
        rows = list(samples(Plan(119000, (9,), 60000), reader, Clock(lambda: reader.time, reader.wait), 0))
        self.assertEqual([row.elapsed for row in rows], [0, 60, 119])
        self.assertEqual([row.slot for row in rows], [0, 1, 2])
        self.assertEqual(rows[-1].values["pid.9/read"], 1000)

    def test_invalid_plans(self):
        self.assertEqual(Plan(1000).interval_ms, 500)
        for pids in ((0,), (42, 42), (True,), tuple(range(1, 18))):
            with self.assertRaises(ValueError):
                Plan(1000, pids)
        for duration, interval in ((1, 1), (200, 500), (10_000_000, 100)):
            with self.assertRaises(ValueError):
                Plan(duration, (), interval)
