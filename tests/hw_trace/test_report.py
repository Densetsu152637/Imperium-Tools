"""Behavioral tests for sparse timelines, scope-aware sums and the actual HTML output."""

import contextlib
import io
import os
import re
import sys
import unittest
from dataclasses import asdict
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "plugins/imperium-tools/tools"))

from hw_trace.__main__ import main
from hw_trace.report import render
from hw_trace.schedule import Sample
from hw_trace.series import references, series_for, statistics, time_range
from hw_trace.storage import SCHEMA, Header, Trace, write_record


def fixture():
    header = Header(
        "win32", "2026-05-01T00:00:00+00:00", 2500,
        {"host": 500, "pdh": 1000}, {"11": "100", "42": "200"}, [3200],
    )
    observations = [
        Sample("host", 0, 0, 0.001, {"machine/ram": 3900, "pid.11/ram": 100, "pid.42/ram": 30}, {}),
        Sample("pdh", 0, 0, 0.01, {"pid.11.gpu.0.2.0/vram": 60, "pid.42.gpu.0.2.0/vram": 20,
                                   "pid.42.gpu.0.3.0/vram": 40}, {}),
        Sample("host", 1, 0.5, 0.001, {"machine/ram": 4000, "machine/cpu": 40, "pid.11/cpu": 15,
                                       "pid.42/cpu": 10, "pid.11/ram": 150, "pid.42/ram": 10}, {}),
        Sample("host", 2, 1.0, 0.002, {"machine/ram": 4100, "machine/cpu": 50, "pid.11/cpu": 15,
                                       "pid.42/cpu": 20}, {}),
        Sample("pdh", 1, 1.01, 0.01, {"pid.11.gpu.0.2.0.engine.0.3d/engine": 30,
                                       "pid.42.gpu.0.2.0.engine.0.3d/engine": 10,
                                       "package.0/cpu_power": 38}, {}),
        Sample("host", 4, 2.0, 0.001, {"machine/ram": 4400, "pid.11/ram": 160},
               {"pid.42": "exited", "schedule": "missed"}),
        Sample("host", 5, 2.5, 0.002, {"machine/cpu": 30, "pid.11/cpu": 12, "machine/ram": 4500},
               {"pid.42": "exited"}),
    ]
    return Trace(header, observations, "complete")


class ReportTests(unittest.TestCase):
    def test_complete_totals_only_and_no_cross_adapter_or_engine_sums(self):
        trace = fixture()
        signals = series_for(trace, time_range(trace, 0, None))
        cpu = signals["sum/cpu"]
        self.assertEqual([point.value for point in cpu.points], [25, 35])
        self.assertEqual(statistics(cpu).mean, 30)
        self.assertEqual(statistics(cpu).covered, 1)
        self.assertEqual(cpu.partials[0].amount, 12)
        self.assertEqual(cpu.partials[0].count, 1)
        self.assertEqual([point.value for point in signals["sum/ram"].points], [130, 160])
        self.assertEqual(statistics(signals["sum.gpu.0.2.0/vram"]).mean, 80)
        self.assertIsNone(statistics(signals["sum.gpu.0.3.0/vram"]))
        self.assertFalse(any(key.startswith("sum") and key.endswith("/engine") for key in signals))

    def test_window_weights_actual_interval_overlap_and_excludes_right_gauge(self):
        trace = fixture()
        signals = series_for(trace, time_range(trace, 0.25, 1))
        cpu = statistics(signals["sum/cpu"])
        self.assertAlmostEqual(cpu.mean, (25 * 0.25 + 35 * 0.5) / 0.75)
        self.assertEqual(cpu.covered, 0.75)
        self.assertEqual(statistics(signals["machine/ram"]).mean, 4000)
        self.assertEqual(statistics(signals["sum/ram"]).mean, 160)
        for start, end in ((1, 1), (2, 1), (-1, 2), (0, 7), (float("nan"), 1)):
            with self.assertRaises(ValueError):
                time_range(trace, start, end)

    def test_expected_lines_must_match_units_subject_and_window(self):
        trace = fixture()
        signals = series_for(trace, time_range(trace, 0, None))
        self.assertEqual(references(["sum/cpu=20%", "machine/ram=123MiB"], signals),
                         {"sum/cpu": 20, "machine/ram": 123})
        for items in (["sum/cpu=20MHz"], ["sum/cpu=120"], ["sum/cpu=nan"],
                      ["pid.4/cpu=0"], ["sum/cpu=1", "sum/cpu=2"], ["sum/cpu=<x>"]):
            with self.assertRaises(ValueError):
                references(items, signals)

    def test_static_document_with_reference_and_timestamped_gap(self):
        trace = fixture()
        html = "".join(render(trace, time_range(trace, 0, None), ["sum/cpu=25"]))
        self.assertIn("default-src 'none'", html)
        self.assertNotRegex(html, r"(?i)<script|https?://|<iframe|onload=")
        self.assertIn('class="reference line1', html)
        self.assertIn("Mean difference +5 percentage points", html)
        self.assertIn("1.000–2.000 s", html)
        self.assertIn("partial totals excluded", html)
        self.assertIn("12 % from 1/2 PIDs", html)
        self.assertIn("2.000 s · Operating system / pid.42", html)
        self.assertIn("3200 MT/s", html)
        self.assertIn("SUM", html)
        self.assertIn('type="checkbox"', html)
        self.assertIn("prefers-color-scheme: dark", html)
        paths = re.findall(r'<path class="actual [^"]*line0" d="([^"]+)"', html)
        self.assertTrue(any(data.count("M") == 2 for data in paths))

    def test_cli_reopens_a_partial_file_offline_and_preserves_existing_output(self):
        trace = fixture()
        with TemporaryDirectory() as directory:
            source = Path(directory) / "trace.jsonl"
            target = Path(directory) / "report.html"
            with source.open("wb") as stream:
                write_record(stream, {"schema": SCHEMA, **asdict(trace.header)})
                for row in trace.samples:
                    write_record(stream, asdict(row))
            args = ["report", str(source), "--out", str(target)]
            with contextlib.redirect_stdout(io.StringIO()), contextlib.redirect_stderr(io.StringIO()):
                self.assertEqual(main([*args, "--expect", "sum/cpu=bad"]), 2)
                self.assertFalse(target.exists())
                self.assertEqual(main([*args, "--expect", "sum/cpu=30"]), 0)
                before = target.read_bytes()
                self.assertIn(b"Partial", before)
                self.assertIn(b"interrupted", before)
                self.assertEqual(main(args), 2)
                self.assertEqual(target.read_bytes(), before)

    def test_cli_can_explicitly_select_recorder_and_one_other_pid(self):
        other = 2 if os.getpid() != 2 else 3
        with patch("hw_trace.__main__.capture", return_value=31) as record:
            with contextlib.redirect_stdout(io.StringIO()):
                result = main(["capture", "--pid", "self", "--pid", str(other), "--duration", "15",
                               "--out", "run.jsonl", "--os-only"])
            self.assertEqual(result, 0)
            plan, _, native = record.call_args.args
            self.assertEqual(plan.pids, (os.getpid(), other))
            self.assertEqual(plan.interval_ms, 500)
            self.assertEqual(plan.duration_ms, 15000)
            self.assertTrue(native)
