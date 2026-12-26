"""Explicit foreground recording. Never launch a workload, helper program or service."""

import os
import sys
from contextlib import ExitStack
from dataclasses import asdict
from datetime import datetime, timezone
from pathlib import Path
from time import monotonic
from typing import BinaryIO

from .core import Plan, Reader
from .providers import Background, Source, windows_sources
from .schedule import Clock, Sample, samples
from .storage import SCHEMA, Budget, Header, LimitExceeded, create, write_record


class Recorder:
    """Validate and flush each row. Synchronize the file periodically and at close."""

    def __init__(self, stream: BinaryIO, header: Header):
        self.stream = stream
        self.budget = Budget(header)
        self.sync_after = monotonic() + 2
        self.host_count = 0
        write_record(stream, {"schema": SCHEMA, **asdict(header)})

    def append(self, sample: Sample) -> None:
        """Commit a complete observation within all reader limits."""
        self.budget.accept(sample)
        write_record(self.stream, asdict(sample))
        if sample.source == "host":
            self.host_count += 1
        if monotonic() >= self.sync_after:
            os.fsync(self.stream.fileno())
            self.sync_after = monotonic() + 2

    def run(self, plan: Plan, reader: Reader, sources: list[Source]) -> int:
        """Complete or mark the recoverable prefix as cancelled or capacity-limited."""
        status = "complete"
        try:
            with ExitStack() as stack:
                start = monotonic()
                workers = Background(sources, start, stack)
                for row in samples(plan, reader, Clock(), start):
                    self.append(row)
                    for extra in workers.drain():
                        self.append(extra)
                for extra in workers.finish():
                    self.append(extra)
        except KeyboardInterrupt:
            status = "cancelled"
            raise
        except LimitExceeded:
            status = "limit"
            raise
        except BaseException:
            # A partial file without a terminal marker is recognized on reopening.
            status = None
            raise
        finally:
            if status and self.host_count:
                write_record(self.stream, {"end": status})
                os.fsync(self.stream.fileno())
        if not self.host_count:
            raise ValueError("no host reading before the deadline, increase duration")
        return self.host_count


def capture(plan: Plan, output: Path, os_only: bool = False) -> int:
    """Bind explicit targets for a single capture and close resources on every exit."""
    with ExitStack() as stack:
        sources = []
        if sys.platform == "win32":
            from .windows import WindowsReader

            reader = WindowsReader(plan.pids, stack)
            sources = windows_sources(plan.interval_ms, reader.active, os_only)
        elif sys.platform == "linux":
            from .linux import LinuxReader

            reader = LinuxReader(plan.pids)
        else:
            raise ValueError("capture requires Windows or Linux. Offline reports are portable")
        periods = {"host": plan.interval_ms, **{source.name: source.period_ms for source in sources}}
        targets = {str(pid): str(start) if start is not None else None
                   for pid, start in reader.starts.items()}
        header = Header(sys.platform, datetime.now(timezone.utc).isoformat(), plan.duration_ms,
                        periods, targets, reader.module_rates)
        with create(output) as stream:
            return Recorder(stream, header).run(plan, reader, sources)
