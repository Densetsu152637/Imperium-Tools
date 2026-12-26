"""Monotonic foreground schedule. Deadlines never depend on wall clock time."""

from collections.abc import Callable, Iterator
from dataclasses import dataclass
from math import floor
from time import monotonic, sleep

from .core import Observation, Plan, Reader, measure, within_capacity


@dataclass(frozen=True, slots=True)
class Clock:
    """Injectable monotonic seconds and delay, shared by capture and tests."""

    now: Callable[[], float] = monotonic
    wait: Callable[[float], None] = sleep


@dataclass(frozen=True, slots=True)
class Sample:
    """One source's actual time in seconds, read span and scope/metric values."""

    source: str
    slot: int
    elapsed: float
    span: float
    values: dict[str, float]
    issues: dict[str, str]


def _deadlines(plan: Plan, clock: Clock, start: float) -> Iterator[tuple[int, float]]:
    interval = plan.interval_ms / 1000
    last = plan.duration_ms // plan.interval_ms
    slot = 0
    while slot <= last:
        remaining = start + slot * interval - clock.now()
        while remaining > 0:
            clock.wait(remaining)
            remaining = start + slot * interval - clock.now()
        elapsed = clock.now() - start
        # A late wake-up belongs to the current slot, never to missed deadlines.
        slot = max(slot, floor(elapsed / interval))
        if slot > last:
            break
        yield slot, elapsed
        # A slow read or flush must not cause an immediate burst of catch-up polls.
        finished = clock.now() - start
        slot = max(slot + 1, floor(finished / interval) + 1)
        if slot * interval - elapsed < interval / 2:
            slot += 1


def samples(plan: Plan, reader: Reader, clock: Clock, start: float) -> Iterator[Sample]:
    """Read once per due slot and expose fresh readings, gaps and target status."""
    previous = None
    for slot, elapsed in _deadlines(plan, clock, start):
        data = reader.read()
        span = clock.now() - start - elapsed
        current = Observation(slot, elapsed, data)
        issues = dict(data.issues)
        for pid, target in data.targets.items():
            if target.state != "ok":
                issues[f"pid.{pid}"] = target.state
        if previous is not None:
            if previous.slot + 1 != slot:
                issues["schedule"] = "missed"
            if data.topology != previous.data.topology:
                issues["machine"] = "topology"
        values = measure(current, previous)
        if not within_capacity(values):
            issues["cpu"] = "capacity"
            values = {key: value for key, value in values.items()
                      if not (key.startswith("pid.") and key.endswith("/cpu"))}
        yield Sample("host", slot, elapsed, span, values, issues)
        previous = current
