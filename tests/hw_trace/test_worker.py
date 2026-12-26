"""Bounded provider ownership and accurate observation times, without live sensors."""

import io
import sys
import unittest
from contextlib import ExitStack, redirect_stderr, redirect_stdout
from dataclasses import asdict, replace
from pathlib import Path
from tempfile import TemporaryDirectory
from threading import Event, Timer
from time import monotonic
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parents[2] / "plugins/imperium-tools/tools"))

from hw_trace import transport
from hw_trace.__main__ import main
from hw_trace.capture import IncompleteCapture, Recorder
from hw_trace.core import Plan, Reading
from hw_trace.providers import Session, Source, observation
from hw_trace.schedule import Sample
from hw_trace.series import series_for, statistics, time_range
from hw_trace.storage import Header, SCHEMA, create, load, read_trace, write_record
from hw_trace.transport import ProviderWorker

_FIXTURE = Path(__file__).with_name("worker_fixture.py").resolve()
_HEADER = Header("win32", "2026-01-01T00:00:00+00:00", 5000,
                 {"host": 500, "pdh": 1000}, {"8": "4"}, [])
_FIRST = Sample("host", 0, 0, 0, {"machine/ram": 1024}, {})


def _ready(worker):
    limit = monotonic() + 30
    while monotonic() < limit:
        if list(worker.drain()):
            return
        worker.wait(.025)
    raise AssertionError("worker handshake missing")


class SlowToEnd:
    """A real worker whose kill takes effect late, or not at all while `delay` is None."""

    def __init__(self, process, delay, interrupt=False):
        self._process = process
        self._delay = delay
        self._interrupt = interrupt

    def __getattr__(self, name):
        return getattr(self._process, name)

    def kill(self):
        if self._delay is not None:
            Timer(self._delay, self._process.kill).start()

    def wait(self, timeout):
        if self._interrupt:
            raise KeyboardInterrupt
        return self._process.wait(timeout=timeout)


class ShutdownTests(unittest.TestCase):
    def setUp(self):
        self.enterContext(patch.object(transport, "_PROGRAM", _FIXTURE))
        self.enterContext(patch.object(transport, "_GRACE", .25))

    def test_worker_owns_open_read_and_close_timeouts_and_drops_torn_ipc(self):
        for mode, expected in (("1", "timeout"), ("2", "timeout"), ("3", "timeout"),
                               ("4", None), ("5", "worker-error"), ("6", None)):
            with self.subTest(mode=mode), ExitStack() as resources:
                worker = ProviderWorker(replace(_HEADER, targets={"8": mode}), resources, self.fail)
                process = worker.process
                worker.start(monotonic())
                _ready(worker)
                started = monotonic()
                worker.close()
                self.assertLess(monotonic() - started, 15)  # Far less than the worker's own 30 seconds.
                self.assertIsNotNone(process.poll())
                self.assertTrue(process.stdout.closed and process.stdin.closed)
                self.assertEqual(worker.status, expected)
                self.assertFalse(list(worker.drain()))

    def test_capture_marks_provider_timeout_and_reaps_on_cancellation(self):
        for cancel in (False, True):
            with self.subTest(cancel=cancel), TemporaryDirectory() as directory:
                path = Path(directory) / "run.jsonl"
                header = replace(_HEADER, targets={"8": "2"})
                children = []
                launch = transport._spawn

                def spawn():
                    children.append(launch())
                    return children[-1]

                def rows(plan, reader, clock, start):
                    yield _FIRST
                    if cancel:
                        raise KeyboardInterrupt
                    yield replace(_FIRST, slot=10, elapsed=5)

                expected = KeyboardInterrupt if cancel else IncompleteCapture
                with patch.object(transport, "_spawn", spawn), patch("hw_trace.capture.samples", rows):
                    with create(path) as stream, self.assertRaises(expected):
                        Recorder(stream, header).run(Plan(5000, (8,)), None)
                self.assertIsNotNone(children[0].poll())
                self.assertEqual(load(path).status, "cancelled" if cancel else "timeout")

    def _record(self, directory, delay=None, interrupt=False, cancel=False):
        """Record against a stalled, slowly ending worker. Returns the trace, the messages, the PID and the error."""
        path = Path(directory) / "run.jsonl"
        launch = transport._spawn
        children = []

        def spawn():
            children.append(launch())
            self.addCleanup(children[-1].wait)
            self.addCleanup(children[-1].kill)
            return SlowToEnd(children[-1], delay, interrupt)

        def rows(plan, reader, clock, start):
            yield _FIRST
            if cancel:
                raise KeyboardInterrupt
            worker = clock.wait.__self__
            for _ in range(300):  # The worker's one complete row arrives before the recording ends.
                clock.wait(.1)
                if worker.rows:
                    break
            yield replace(_FIRST, slot=10, elapsed=5)

        expected = KeyboardInterrupt if interrupt or cancel else IncompleteCapture
        messages = io.StringIO()
        header = replace(_HEADER, targets={"8": "2"})
        with (patch.object(transport, "_spawn", spawn), patch("hw_trace.capture.samples", rows),
              redirect_stderr(messages), create(path) as stream, self.assertRaises(expected) as raised):
            Recorder(stream, header).run(Plan(5000, (8,)), None)
        return load(path), messages.getvalue(), children[0], raised.exception

    def test_a_source_without_a_single_row_makes_the_recording_partial(self):
        self.enterContext(patch.object(transport, "_GRACE", 30))
        rows = [_FIRST, replace(_FIRST, slot=10, elapsed=5)]
        for mode, code, status in (("7", 4, "missed"), ("8", 0, "complete")):
            with self.subTest(mode=mode), TemporaryDirectory() as directory:
                path = Path(directory) / "run.jsonl"
                messages = io.StringIO()

                def record(plan, output, os_only):
                    with create(output) as stream:
                        return Recorder(stream, replace(_HEADER, targets={"8": mode})).run(plan, None)

                with (patch("hw_trace.__main__.capture", record), patch("hw_trace.capture.samples", return_value=rows),
                      redirect_stderr(messages), redirect_stdout(io.StringIO())):
                    result = main(["capture", "--duration", "5", "--pid", "8", "--out", str(path)])
                trace = load(path)
                self.assertEqual((result, trace.status), (code, status))
                self.assertEqual("pdh" in {row.source for row in trace.samples}, status == "complete")
                self.assertEqual(status in messages.getvalue(), code == 4)

    def test_the_worker_gets_the_system_drive_and_no_other_private_settings(self):
        with patch.dict("os.environ", {"SystemDrive": "C:", "PRIVATE_TOKEN": "x"}), patch("subprocess.Popen") as popen:
            transport._spawn()
        environment = popen.call_args.kwargs["env"]
        self.assertEqual({name.upper(): value for name, value in environment.items()}["SYSTEMDRIVE"], "C:")
        self.assertNotIn("PRIVATE_TOKEN", environment)

    def test_a_worker_that_needs_longer_than_a_second_to_end_is_still_reaped(self):
        self.assertGreaterEqual(transport._KILL_WAIT, 10)
        self.enterContext(patch.object(transport, "_KILL_WAIT", 60))  # A loaded test machine adds its own delay.
        with TemporaryDirectory() as directory:
            trace, messages, child, error = self._record(directory, delay=1.5)
        self.assertIsNotNone(child.poll())
        self.assertEqual((trace.status, messages), ("timeout", ""))
        self.assertIn("timeout", str(error))

    def test_a_worker_that_never_ends_is_named_and_the_recording_is_finished(self):
        self.enterContext(patch.object(transport, "_KILL_WAIT", .2))
        for case, status in (({}, "timeout"), ({"cancel": True}, "cancelled"),
                             ({"interrupt": True}, "cancelled")):
            with self.subTest(case=case), TemporaryDirectory() as directory:
                trace, messages, child, _ = self._record(directory, **case)
                self.assertIsNone(child.poll())
                self.assertIn(f"PID {child.pid}", messages)
                self.assertEqual(messages.count("PID"), 1)
                self.assertEqual(trace.status, status)
                sources = [row.source for row in trace.samples]
                self.assertEqual(sources.count("host"), 1 if case.get("cancel") else 2)
                if not case:
                    self.assertIn("pdh", sources)

    def test_a_refused_kill_does_not_lose_the_recording(self):
        self.enterContext(patch.object(transport, "_KILL_WAIT", .2))
        self.enterContext(patch.object(SlowToEnd, "kill", side_effect=PermissionError))
        with TemporaryDirectory() as directory:
            trace, messages, child, _ = self._record(directory)
        self.assertIn(f"PID {child.pid}", messages)
        self.assertEqual(trace.status, "timeout")

    def test_interruption_during_write_does_not_terminate_a_torn_record(self):
        def torn(stream, data):
            if data.get("slot") == 1:
                stream.write(b'{"source":')
                raise KeyboardInterrupt
            write_record(stream, data)

        with TemporaryDirectory() as directory:
            path = Path(directory) / "recover.jsonl"
            header = replace(_HEADER, platform="linux", periods={"host": 500})
            rows = [_FIRST, replace(_FIRST, slot=1, elapsed=.5)]
            with patch("hw_trace.capture.samples", return_value=rows), patch("hw_trace.capture.write_record", torn):
                with create(path) as stream, self.assertRaises(KeyboardInterrupt):
                    Recorder(stream, header).run(Plan(5000, (8,)), None)
            self.assertTrue(path.read_bytes().endswith(b'{"source":'))
            self.assertEqual(load(path).status, "interrupted")
            self.assertEqual(load(path).samples, [_FIRST])


class AcquisitionTests(unittest.TestCase):
    def test_midpoints_stale_spans_and_interval_recovery(self):
        session = Session(0, 5, Event(), lambda row: None)
        source = Source("pdh", 1000, lambda resources: None)
        output = io.BytesIO()
        write_record(output, {"schema": SCHEMA, **asdict(_HEADER)})
        write_record(output, asdict(_FIRST))
        timings = [(0, .1, .05), (1, 1.35, 1.175), (2, 3.05, 2.1),
                   (3.1, 3.2, 3.15), (4.1, 4.2, 4.15)]
        rows = []
        for began, end, measured in timings:
            values = {"disk.1/disk_read": 200, "gpu.0.1.0/vram": 50}
            point = observation(source, session, Reading(values, {}, measured),
                                (began, end), rows[-1] if rows else None)
            rows.append(point)
            write_record(output, asdict(point))
        self.assertEqual(rows[2].issues, {"pdh": "stale"})
        self.assertFalse(rows[2].values)
        self.assertNotIn("disk.1/disk_read", rows[3].values)
        write_record(output, {"end": "complete"})
        output.seek(0)
        trace = read_trace(output)
        self.assertEqual(trace.status, "missed")
        series = series_for(trace, time_range(trace, 0, None))
        rates = series["disk.1/disk_read"]
        self.assertEqual([p.slot for p in rates.points], [1, 4])
        self.assertAlmostEqual(statistics(rates).covered, 2.125)
        self.assertEqual(rates.points[0].begin, .05)
        self.assertEqual(rates.points[0].end, 1.175)
        self.assertEqual([p.slot for p in series["gpu.0.1.0/vram"].points], [0, 1, 3, 4])

    def test_slow_gauges_never_count_against_an_earlier_window(self):
        session = Session(0, 5, Event(), lambda row: None)
        source = Source("wddm", 500, lambda resources: None)
        reading = Reading({"gpu.0.1.0/node_clock": 1234})
        row = observation(source, session, reading, (.1, .55), None)
        self.assertEqual(row.elapsed, .55)
        stalled = observation(source, session, reading, (.1, 2.1), None)
        self.assertEqual(stalled.issues, {"wddm": "stale"})
        self.assertEqual(stalled.values, {})
