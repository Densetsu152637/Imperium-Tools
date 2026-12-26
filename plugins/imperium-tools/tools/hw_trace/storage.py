"""Exclusive, bounded JSON Lines storage with an independently readable prefix."""

import json
import math
import os
import re
import stat
from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import BinaryIO

from .core import MAX_ROWS, MIB, Plan, within_capacity
from .paths import local_path
from .metrics import METRICS, SOURCES, valid_channel
from .schedule import Sample

SCHEMA = "imperium-hardware/1"
MAX_BYTES = 64 * MIB
MAX_LINE = 512 * 1024
# The worker's last message to the recorder. It is not part of a recording.
DONE = {"done": True}
MAX_POINTS = 1_500_000
MAX_SERIES = 1024
_ERRORS = {
    "unavailable", "denied", "reused", "exited", "partial", "topology", "groups",
    "baseline", "missed", "reset", "capacity", "stale",
}
_ISSUE_KEY = re.compile(
    r"machine|cores|cpu|host|ram|disk|schedule|pdh|nvapi|nvml|wddm|"
    r"(?:pid|disk|(?:nvapi\.|nvml\.)?gpu)(?:\.[0-9]{1,20}){1,3}"
)


class LimitExceeded(ValueError):
    """Stop writing before a capture exceeds the offline reader's resource budget."""


@dataclass(frozen=True, slots=True)
class Header:
    """The only persistent process identifiers are the requested PIDs and start tokens."""

    platform: str
    started: str
    duration_ms: int
    periods: dict[str, int]
    targets: dict[str, str | None]
    configured_mt: list[int]


@dataclass(frozen=True, slots=True)
class Trace:
    """A validated trace, whose missing completion record denotes an interruption."""

    header: Header
    samples: list[Sample]
    status: str


def create(path: Path) -> BinaryIO:
    """Create a new file exclusively with a private Unix mode. Never replace a trace."""
    path = local_path(path)
    return os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL |
                            getattr(os, "O_BINARY", 0), 0o600), "wb")


def _number(value: object, maximum: float) -> bool:
    return type(value) in (int, float) and 0 <= value <= maximum and math.isfinite(value)


def _header(row: dict) -> Header:
    fields = {key: value for key, value in row.items() if key != "schema"}
    if row.get("schema") != SCHEMA or fields.keys() != Header.__annotations__.keys():
        raise ValueError("unknown trace version or header fields")
    header = Header(**fields)
    if header.platform not in ("win32", "linux"):
        raise ValueError("unknown recording platform")
    if not isinstance(header.started, str) or not re.fullmatch(r"[0-9T:+.-]{20,36}", header.started):
        raise ValueError("invalid recording timestamp")
    stamp = datetime.fromisoformat(header.started)
    if stamp.tzinfo is None or stamp.utcoffset().total_seconds() != 0:
        raise ValueError("expected a UTC timestamp")
    periods = header.periods
    if not isinstance(periods, dict) or "host" not in periods or not periods.keys() <= SOURCES.keys():
        raise ValueError("invalid source table")
    if header.platform == "linux" and periods.keys() != {"host"}:
        raise ValueError("unsupported Linux provider")
    if not isinstance(header.targets, dict) or len(header.targets) > 16:
        raise ValueError("invalid process list")
    for pid, token in header.targets.items():
        if not re.fullmatch("[1-9][0-9]{0,9}", pid):
            raise ValueError("invalid PID")
        if token is not None and (not isinstance(token, str) or not re.fullmatch("[0-9]{1,20}", token)):
            raise ValueError("invalid PID start token")
    plan = Plan(header.duration_ms, tuple(map(int, header.targets)), periods["host"])
    for name, period in periods.items():
        minimum = {"pdh": 1000, "nvapi": 1000, "nvml": 500}.get(name, 0)
        if type(period) is not int or period != max(plan.interval_ms, minimum):
            raise ValueError("invalid source cadence")
    rates = header.configured_mt
    if not isinstance(rates, list) or len(rates) > 256 or any(
        type(rate) is not int or not 0 < rate < 65535 for rate in rates
    ):
        raise ValueError("invalid memory module rate")
    return header


def _check_issues(row: Sample, header: Header) -> None:
    if not isinstance(row.issues, dict) or len(row.issues) > MAX_SERIES:
        raise ValueError("invalid counter status")
    for key, value in row.issues.items():
        if not _ISSUE_KEY.fullmatch(key) or not isinstance(value, str) or value not in _ERRORS:
            raise ValueError("unknown counter status")
        if key.startswith("pid.") and key[4:] not in header.targets:
            raise ValueError("undeclared PID")
        if key.startswith("pid.") and any(k.startswith((key + "/", key + ".")) for k in row.values):
            raise ValueError("unavailable target has readings")


class Budget:
    """Use the same schema and cumulative limits for capture and offline input."""

    def __init__(self, header: Header):
        self.header = header
        self.last_slot = Plan(header.duration_ms, (), header.periods["host"]).last_slot
        self.seen = {}
        self.points = 0
        self.channels = {}
        self.last_observation = {}
        self.terminal = {}

    def accept(self, row: Sample) -> None:
        """Validate times, status and channel identity before accepting a sample."""
        if not isinstance(row.source, str) or row.source not in self.header.periods:
            raise ValueError("unknown source")
        if type(row.slot) is not int or not 0 <= row.slot < MAX_ROWS:
            raise ValueError("invalid time slot")
        if not _number(row.elapsed, self.header.duration_ms / 1000 + 61) or not _number(row.span, 86400):
            raise ValueError("invalid sample time")
        period = self.header.periods[row.source] / 1000
        due = row.slot * period
        if row.source == "host":
            if row.slot > self.last_slot:
                raise ValueError("host deadline outside capture plan")
            due = min(due, self.header.duration_ms / 1000)
        # Provider timestamps are at acquisition, which may cross a slot boundary.
        allowance = 0 if row.source == "host" else row.span
        if not due - 1e-6 <= row.elapsed < due + period + allowance + 1e-6:
            raise ValueError("source slot does not match elapsed time")
        last = self.seen.get(row.source)
        if last and (row.slot <= last.slot or row.elapsed <= last.elapsed):
            raise ValueError("out-of-order sample")
        if not isinstance(row.values, dict) or len(row.values) > MAX_SERIES:
            raise LimitExceeded("too many channels")
        _check_issues(row, self.header)
        if row.source != "host" and row.values and row.elapsed > self.header.duration_ms / 1000:
            raise ValueError("provider observation after capture deadline")
        if row.values and (row.span >= period or row.issues.get(row.source) == "stale"):
            raise ValueError("stale observation has readings")
        self.points += len(row.values) + len(row.issues)
        if self.points > MAX_POINTS:
            raise LimitExceeded("too many samples")
        for key, value in row.values.items():
            if key not in self.channels:
                if not valid_channel(row.source, key, self.header.targets):
                    raise ValueError("invalid channel")
                if self.header.platform == "win32" and row.source == "host" and key.startswith("disk."):
                    raise ValueError("unexpected source for physical disk")
                self.channels[key] = row.source
            metric = METRICS[key.split("/")[1]]
            if self.channels[key] != row.source or not _number(value, 100 if metric.unit == "%" else 1e20):
                raise ValueError("invalid measurement or source")
        if len(self.channels) > MAX_SERIES:
            raise LimitExceeded("too many distinct channels")
        if not within_capacity(row.values):
            raise ValueError("selected processes exceed machine CPU capacity")
        self._lifetimes(row)
        self.seen[row.source] = row

    def _lifetimes(self, row: Sample) -> None:
        # Arrival order is independent across providers. Compare observation times
        # in both directions, including a GPU row received before an earlier exit.
        for scope, reason in row.issues.items():
            if scope.startswith("pid.") and reason in ("exited", "reused"):
                # A host row is timestamped at the start of a read. The process
                # could still be alive while an overlapping GPU sample was taken.
                observed = row.elapsed + row.span if row.source == "host" else row.elapsed
                end = min(observed, self.terminal.get(scope, math.inf))
                if self.last_observation.get(scope, -1) >= end:
                    raise ValueError("process reading at or after identity loss")
                self.terminal[scope] = end
        for key in row.values:
            if not key.startswith("pid."):
                continue
            scope = "pid." + key.split(".")[1].partition("/")[0]
            if row.elapsed >= self.terminal.get(scope, math.inf):
                raise ValueError("process reading at or after identity loss")
            self.last_observation[scope] = max(row.elapsed, self.last_observation.get(scope, -1))


def _pairs(pairs: list[tuple[str, object]]) -> dict:
    value = dict(pairs)
    if len(value) != len(pairs):
        raise ValueError("duplicate JSON key")
    return value


def _decode(line: bytes) -> dict:
    try:
        row = json.loads(line.decode("utf-8"), object_pairs_hook=_pairs)
    except (ValueError, RecursionError) as error:
        raise ValueError("invalid trace JSON") from error
    if not isinstance(row, dict):
        raise ValueError("expected a JSON object")
    return row


def load(path: Path) -> Trace:
    """Reject bad complete rows. A torn final row leaves earlier observations readable."""
    path = local_path(path)
    if not stat.S_ISREG(path.stat().st_mode):
        raise ValueError("expected a regular input file")
    with path.open("rb") as stream:
        if os.fstat(stream.fileno()).st_size > MAX_BYTES:
            raise LimitExceeded("trace exceeds 64 MiB")
        return read_trace(stream)


def read_trace(stream: BinaryIO) -> Trace:
    """Parse at most the declared line, total byte, source, row and channel budgets."""
    header = None
    samples = []
    total = 0
    status = "interrupted"
    while line := stream.readline(MAX_LINE + 1):
        total += len(line)
        if len(line) > MAX_LINE or total > MAX_BYTES:
            raise LimitExceeded("trace or record too large")
        if status != "interrupted":
            raise ValueError("data follows the end record")
        if not line.endswith(b"\n"):
            break
        row = _decode(line)
        if header is None:
            header = _header(row)
            budget = Budget(header)
        elif row.keys() == {"end"} and row["end"] in ("complete", "cancelled", "limit", "timeout", "worker-error", "missed"):
            status = row["end"]
        elif row.keys() == Sample.__annotations__.keys():
            sample = Sample(**row)
            budget.accept(sample)
            samples.append(sample)
        else:
            raise ValueError("invalid trace row")
    if header is None or "host" not in budget.seen:
        raise ValueError("trace contains no complete host observations")
    endpoint = budget.seen["host"]
    if status == "complete" and (
        endpoint.slot != budget.last_slot
        or endpoint.issues.get("host") == "stale"
        or endpoint.span >= header.periods["host"] / 1000
    ):
        status = "missed"
    return Trace(header, samples, status)


def write_record(stream: BinaryIO, data: dict) -> None:
    """Flush every line, leaving room for a visible terminal marker after a limit."""
    encoded = (json.dumps(data, allow_nan=False, separators=(",", ":")) + "\n").encode()
    reserve = 0 if "end" in data else 128
    if len(encoded) > MAX_LINE or stream.tell() + len(encoded) + reserve > MAX_BYTES:
        raise LimitExceeded("trace reached the file size limit")
    if stream.write(encoded) != len(encoded):
        raise OSError("short trace write")
    stream.flush()
