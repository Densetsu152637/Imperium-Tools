"""Foreground recording. Only slow native APIs run in a private, bounded child."""

import os
import sys
from contextlib import ExitStack
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path
from time import monotonic
from typing import BinaryIO

from .core import Plan, Reader
from .providers import windows_periods
from .schedule import Clock, Sample, samples
from .storage import SCHEMA, Budget, Header, LimitExceeded, create, write_record
from .transport import ProviderWorker


class IncompleteCapture(ValueError):
    """A terminal marker records why the requested period was not fully captured."""


def _report_leftover(pid: int) -> None:
    """Name the process on every way out: a finished, limited or cancelled recording."""
    print(f"The recorder's helper process (PID {pid}) was told to stop but is still running. "
          "What was recorded is kept. If that Python process does not end by itself, end it yourself.",
          file=sys.stderr)


class Recorder:
    """Validate and flush each row. Synchronize the file periodically and at close."""

    def __init__(self, stream: BinaryIO, header: Header):
        self.stream = stream
        self.budget = Budget(header)
        self.sync_after = monotonic() + 2
        self.host_count = 0
        self.at_boundary = True
        write_record(stream, {"schema": SCHEMA, **asdict(header)})

    def append(self, sample: Sample) -> None:
        """Commit one observation. A torn write must never receive a terminal marker."""
        self.budget.accept(sample)
        self.at_boundary = False
        try:
            write_record(self.stream, asdict(sample))
        except LimitExceeded:
            # Capacity rejection precedes the first byte of the line.
            self.at_boundary = True
            raise
        self.at_boundary = True
        if sample.source == "host":
            self.host_count += 1
        if monotonic() >= self.sync_after:
            os.fsync(self.stream.fileno())
            self.sync_after = monotonic() + 2

    def _collect(self, plan: Plan, reader: Reader) -> str:
        with ExitStack() as stack:
            worker = ProviderWorker(self.budget.header, stack, _report_leftover)
            start = monotonic()
            worker.start(start)
            for row in samples(plan, reader, Clock(wait=worker.wait), start):
                self.append(row)
                for extra in worker.drain():
                    self.append(extra)
            worker.close()
            for extra in worker.drain():
                self.append(extra)
            if worker.status:
                return worker.status
        last = self.budget.seen.get("host")
        if last is None or last.slot != plan.last_slot or last.issues.get("host") == "stale":
            return "missed"
        # A worker that started too late says it is done without one reading. An unavailable source still sends a row.
        if not self.budget.header.periods.keys() <= self.budget.seen.keys():
            return "missed"
        return "complete"

    def run(self, plan: Plan, reader: Reader) -> int:
        """Complete or mark a recoverable prefix, including cancellation and timeouts."""
        status = None
        try:
            status = self._collect(plan, reader)
        except KeyboardInterrupt:
            status = "cancelled"
            raise
        except LimitExceeded:
            status = "limit"
            raise
        finally:
            if status and self.at_boundary and self.host_count:
                write_record(self.stream, {"end": status})
                os.fsync(self.stream.fileno())
        if not self.host_count:
            raise IncompleteCapture("No host observation. Try a longer duration.")
        if status != "complete":
            raise IncompleteCapture(f"Partial hardware trace saved ({status}).")
        return self.host_count


def capture(plan: Plan, output: Path, os_only: bool = False) -> int:
    """Bind explicit targets for a single capture and close resources on every exit."""
    with ExitStack() as stack:
        if sys.platform == "win32":
            from .windows import WindowsReader

            reader = WindowsReader(plan.pids, stack)
            periods = windows_periods(plan.interval_ms, os_only)
        elif sys.platform == "linux":
            from .linux import LinuxReader

            reader = LinuxReader(plan.pids)
            periods = {"host": plan.interval_ms}
        else:
            raise ValueError("capture requires Windows or Linux. Offline reports are portable")
        targets = {str(pid): str(start) if start is not None else None
                   for pid, start in reader.starts.items()}
        header = Header(sys.platform, datetime.now(timezone.utc).isoformat(), plan.duration_ms,
                        periods, targets, reader.module_rates)
        with create(output) as stream:
            return Recorder(stream, header).run(plan, reader)
