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
    duration = plan.duration_ms / 1000
    slot = 0
    while slot <= plan.last_slot:
        due = min(duration, slot * interval)
        while (remaining := start + due - clock.now()) > 0:
            clock.wait(remaining)
        elapsed = clock.now() - start
        if elapsed >= duration + interval:
            break
        # A late wake-up can cover the end, never several backdated samples.
        if elapsed >= duration:
            slot = plan.last_slot
        else:
            slot = max(slot, floor(elapsed / interval))
        yield slot, elapsed
        if slot == plan.last_slot:
            break
        finished = clock.now() - start
        if finished > duration:
            break
        slot = min(plan.last_slot, max(slot + 1, floor(finished / interval) + 1))
        if slot != plan.last_slot and slot * interval - elapsed < interval / 2:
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
        if span >= plan.interval_ms / 1000:
            yield Sample("host", slot, elapsed, span, {}, {**issues, "host": "stale"})
            previous = None
            continue
        if previous is None and slot:
            issues["schedule"] = "missed"
        values = measure(current, previous)
        if not within_capacity(values):
            issues["cpu"] = "capacity"
            values = {key: value for key, value in values.items()
                      if not (key.startswith("pid.") and key.endswith("/cpu"))}
        yield Sample("host", slot, elapsed, span, values, issues)
        previous = current
