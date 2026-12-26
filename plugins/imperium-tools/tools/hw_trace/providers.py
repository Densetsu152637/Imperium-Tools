"""Windows source factories and acquisition timing, independent of worker transport."""

from collections.abc import Callable
from contextlib import ExitStack
from dataclasses import dataclass
from threading import Event
from time import monotonic

from .core import Reading
from .metrics import METRICS
from .schedule import Sample


@dataclass(frozen=True, slots=True)
class Source:
    """A source's minimum interval and a factory tied to its sampling thread."""

    name: str
    period_ms: int
    open_reader: Callable[[ExitStack], Callable[[], Reading]]


def windows_periods(interval_ms: int, os_only: bool) -> dict[str, int]:
    """Set the per-source cadence without probing or loading native interfaces."""
    periods = {"host": interval_ms, "pdh": max(1000, interval_ms), "wddm": interval_ms}
    if not os_only:
        periods.update(nvapi=max(1000, interval_ms), nvml=max(500, interval_ms))
    return periods


def windows_sources(interval_ms: int, active: Callable[[], set[int]], os_only: bool) -> list[Source]:
    """Use native Windows counters and, unless excluded, system display-driver APIs."""
    from .pdh import PdhReader
    from .wddm import WddmReader

    periods = windows_periods(interval_ms, os_only)
    sources = [
        Source("pdh", periods["pdh"], lambda stack: PdhReader(stack, active).read),
        Source("wddm", periods["wddm"], lambda stack: WddmReader(stack).read),
    ]
    if not os_only:
        from .nvidia import NvApi, Nvml

        sources.extend([
            Source("nvapi", periods["nvapi"], lambda stack: NvApi(stack).read),
            Source("nvml", periods["nvml"], lambda stack: Nvml(stack).read),
        ])
    return sources


@dataclass(frozen=True, slots=True)
class Session:
    """A shared monotonic timebase, cancellation signal and bounded record sink."""

    start: float
    deadline: float
    stop: Event
    emit: Callable[[Sample], None]


def observation(source: Source, timing: Session, reading: Reading,
                bounds: tuple[float, float], previous: Sample | None) -> Sample:
    """Use PDH's collection midpoint or the completed gauge read, never a future value."""
    began, end = bounds
    period = source.period_ms / 1000
    span = end - began
    slot = int((began - timing.start) / period)
    observed = reading.observed if reading.observed is not None else end
    if span >= period or not began <= observed <= end or observed > timing.deadline:
        return Sample(source.name, slot, end - timing.start, span, {}, {source.name: "stale"})
    issues = dict(reading.issues)
    values = reading.values
    if previous is not None and previous.slot + 1 != slot:
        issues["schedule"] = "missed"
    if source.name == "pdh" and (
        previous is None or previous.slot + 1 != slot or previous.issues.get("pdh") == "stale"
    ):
        # Don't charge a delta to the first useful point following a stale baseline.
        values = {key: value for key, value in values.items()
                  if not METRICS[key.split("/")[1]].interval and not key.endswith("/gpu")}
    return Sample(source.name, slot, observed - timing.start, span, values, issues)


def sample_source(source: Source, session: Session) -> None:
    """One persistent reader per thread, scheduled no faster than its source permits."""
    period = source.period_ms / 1000
    with ExitStack() as resources:
        try:
            read = source.open_reader(resources)
        except (OSError, AttributeError):
            elapsed = monotonic() - session.start
            session.emit(Sample(source.name, int(elapsed / period), elapsed, 0, {},
                                {source.name: "unavailable"}))
            return
        previous = None
        while not session.stop.is_set():
            began = monotonic()
            if began >= session.deadline:
                return
            try:
                point = read()
            except (OSError, ValueError):
                point = Reading({}, {source.name: "unavailable"})
            previous = observation(source, session, point, (began, monotonic()), previous)
            session.emit(previous)
            due = min(began + period, session.deadline)
            while (remaining := due - monotonic()) > 0:
                if session.stop.wait(remaining):
                    return
