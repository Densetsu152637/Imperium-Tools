"""Round trips, truncation, cancellation and hostile trace boundaries."""

import io
import os
import sys
import unittest
from dataclasses import asdict, replace
from pathlib import Path
from tempfile import TemporaryDirectory
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "plugins/imperium-tools/tools"))

from hw_trace.capture import Recorder, capture
from hw_trace.core import Plan
from hw_trace.schedule import Sample
from hw_trace.storage import (
    MAX_LINE, SCHEMA, Header, LimitExceeded, create, load, read_trace, write_record,
)


HEADER = Header("linux", "2026-01-01T12:30:00+00:00", 1000, {"host": 500}, {"8": "500"}, [])
FIRST = Sample("host", 0, 0, 0.001, {"machine/ram": 120, "pid.8/ram": 12}, {})
SECOND = Sample("host", 1, 0.5, 0.002, {"machine/cpu": 25}, {"pid.8": "exited"})


def _trace(*rows, version=SCHEMA):
    data = io.BytesIO()
    write_record(data, {"schema": version, **asdict(HEADER)})
    for row in rows:
        write_record(data, asdict(row))
    return data.getvalue()


class StorageTests(unittest.TestCase):
    def test_torn_tail_salvages_only_complete_lines(self):
        data = _trace(FIRST, SECOND)
        trace = read_trace(io.BytesIO(data + b'{"source":"ho'))
        self.assertEqual(trace.status, "interrupted")
        self.assertEqual(trace.samples, [FIRST, SECOND])
        with self.assertRaises(ValueError):
            read_trace(io.BytesIO(data + b'{"source":"ho\n'))

    def test_invalid_version_shape_and_size(self):
        records = [
            _trace(FIRST, version="unknown"), _trace(FIRST, FIRST), _trace(SECOND, FIRST),
            b"{}\n", _trace(FIRST) + b'{"end":"complete"}\n{}\n',
            _trace(FIRST) + b'{"end":"complete","end":"cancelled"}\n',
            _trace(FIRST).replace(b"120", b"NaN"),
            _trace(FIRST).replace(b"120", b"1e400"),
            _trace(FIRST).replace(b"120", b"[[["),
            _trace(FIRST).replace(b"machine/ram", b"<script>/ram"),
        ]
        for data in records:
            with self.assertRaises(ValueError):
                read_trace(io.BytesIO(data))
        with self.assertRaises(LimitExceeded):
            read_trace(io.BytesIO(b"x" * (MAX_LINE + 1)))

    def test_unknown_pid_out_of_bounds_and_false_zero(self):
        for row in (
            replace(FIRST, source="pdh"), replace(FIRST, span=-1), replace(FIRST, elapsed=True),
            replace(FIRST, slot=False), replace(FIRST, slot=3, elapsed=1.5),
            replace(FIRST, slot=0, elapsed=0.75), replace(FIRST, slot=1, elapsed=0),
            replace(FIRST, values={"pid.9/ram": 1}),
            replace(FIRST, values={"pid.8/cpu": 101}), replace(FIRST, values={"pid.8/cpu": False}),
            replace(FIRST, values={"pid.8/ram": 0}, issues={"pid.8": "denied"}),
            replace(FIRST, issues={"pid.9": "exited"}), replace(FIRST, issues={"machine": "<x>"}),
        ):
            with self.assertRaises(ValueError):
                read_trace(io.BytesIO(_trace(row)))

    def test_cancel_flushes_recoverable_rows_and_output_is_exclusive(self):
        def interrupt(*args):
            yield FIRST
            raise KeyboardInterrupt

        with TemporaryDirectory() as directory, patch("hw_trace.capture.samples", interrupt):
            path = Path(directory) / "trace.jsonl"
            with create(path) as stream, self.assertRaises(KeyboardInterrupt):
                Recorder(stream, HEADER).run(Plan(1000, (8,)), None, [])
            with self.assertRaises(FileExistsError):
                create(path)
            self.assertEqual(load(path).status, "cancelled")
            self.assertEqual(load(path).samples, [FIRST])

    def test_point_limit_keeps_prior_data_readable(self):
        with TemporaryDirectory() as directory, patch("hw_trace.capture.samples", return_value=[FIRST, SECOND]):
            path = Path(directory) / "short.jsonl"
            with create(path) as stream, patch("hw_trace.storage.MAX_POINTS", 2), self.assertRaises(LimitExceeded):
                Recorder(stream, HEADER).run(Plan(1000, (8,)), None, [])
            self.assertEqual(load(path).status, "limit")
            self.assertEqual(load(path).samples, [FIRST])

    @unittest.skipUnless(
        os.environ.get("GITHUB_ACTIONS") == "true"
        and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
        and sys.platform in ("linux", "win32"),
        "only sample the test process on hosted Windows and Linux runners",
    )
    def test_hosted_native_self_capture(self):
        with TemporaryDirectory() as directory:
            path = Path(directory) / "private.jsonl"
            pid = os.getpid()
            count = capture(Plan(2500, (pid,)), path, os_only=True)
            trace = load(path)
            self.assertEqual(trace.status, "complete")
            self.assertGreaterEqual(count, 2)
            self.assertIsNotNone(trace.header.targets[str(pid)])
            keys = {key for row in trace.samples for key in row.values}
            self.assertIn("machine/ram", keys)
            self.assertIn("machine/cpu", keys)
            self.assertIn(f"pid.{pid}/cpu", keys)
            self.assertIn(f"pid.{pid}/ram", keys)
            self.assertFalse({"nvapi", "nvml"} & trace.header.periods.keys())
