"""Pure window selection, additive PID totals, coverage and expected-value comparisons."""

import math
import re
from collections import defaultdict
from dataclasses import dataclass, field

from .metrics import ADDITIVE, METRICS
from .schedule import Sample
from .storage import Trace


@dataclass(frozen=True, slots=True)
class Window:
    """Displayed seconds. Gauge windows are half-open except for the default endpoint."""

    start: float
    stop: float
    include_end: bool = False

    def includes(self, when: float) -> bool:
        """Determine whether a point reading lies in this window."""
        return self.start <= when < self.stop or self.include_end and when == self.stop


def time_range(trace: Trace, start: float, stop: float | None) -> Window:
    """Validate the requested elapsed window, retaining missed final slots as gaps."""
    end = max(row.elapsed for row in trace.samples)
    if trace.status in ("complete", "missed", "timeout", "worker-error"):
        end = max(end, trace.header.duration_ms / 1000)
    end = max(end, trace.header.periods["host"] / 1000)
    right = stop if stop is not None else end
    if not 0 <= start < right <= end or right - start < 0.000001:
        raise ValueError(f"choose a time range between 0 and {end:g} seconds")
    return Window(start, right, stop is None)


@dataclass(frozen=True, slots=True)
class Point:
    """An instant or the clipped portion of one measured interval, never interpolated."""

    slot: int
    begin: float
    end: float
    value: float


@dataclass(frozen=True, slots=True)
class Partial:
    """A subtotal excluded from complete comparison because some PIDs are absent."""

    when: float
    amount: float
    count: int


@dataclass(slots=True)
class Series:
    """A sparse, ordered signal. Missing slots consume no points and break the line."""

    key: str
    source: str
    points: list[Point] = field(default_factory=list)
    partials: list[Partial] = field(default_factory=list)

    @property
    def metric(self) -> str:
        """Return the versioned metric name, without its device and PID scope."""
        return self.key.split("/")[1]

    @property
    def interval(self) -> bool:
        """PDH GPU busy is an interval. Driver APIs report provider-window snapshots."""
        return METRICS[self.metric].interval or (self.source == "pdh" and self.metric == "gpu")


@dataclass(frozen=True, slots=True)
class Stats:
    """Extrema and time- or observation-weighted mean of the displayed samples."""

    low: float
    mean: float
    peak: float
    peak_at: float
    covered: float


def statistics(series: Series) -> Stats | None:
    """Exclude gaps and partials. Prorate an interval only by its actual overlap."""
    if not series.points:
        return None
    low = min(p.value for p in series.points)
    peak = max(series.points, key=lambda point: point.value)
    if series.interval:
        covered = math.fsum(p.end - p.begin for p in series.points)
        total = math.fsum(p.value * (p.end - p.begin) for p in series.points)
    else:
        covered = len(series.points)
        total = math.fsum(p.value for p in series.points)
    return Stats(low, total / covered, peak.value, peak.end, covered)


def _point(row: Sample, previous: Sample | None, window: Window, signal: Series,
           value: float) -> Point | None:
    if signal.interval:
        if previous is None or row.slot != previous.slot + 1 or previous.issues.get(row.source) == "stale":
            return None
        begin = max(previous.elapsed, window.start)
        end = min(row.elapsed, window.stop)
        if begin >= end:
            return None
        return Point(row.slot, begin, end, value)
    if window.includes(row.elapsed):
        return Point(row.slot, row.elapsed, row.elapsed, value)
    return None


def _totals(row: Sample) -> dict[str, list[float]]:
    buckets = defaultdict(list)
    for key, number in row.values.items():
        if not key.startswith("pid."):
            continue
        scope, metric = key.split("/")
        if metric in ADDITIVE:
            device = scope.split(".", 2)
            suffix = "." + device[2] if len(device) > 2 else ""
            buckets[f"sum{suffix}/{metric}"].append(number)
    return buckets


def _seed(trace: Trace) -> dict[str, Series]:
    # List requested PIDs even if a protected process never supplied a single value.
    result = {}
    targets = trace.header.targets
    for metric in ("cpu", "ram", "read", "write"):
        if metric in ("cpu", "ram"):
            key = f"machine/{metric}"
            result[key] = Series(key, "host")
        if targets:
            for pid in targets:
                key = f"pid.{pid}/{metric}"
                result[key] = Series(key, "host")
            key = f"sum/{metric}"
            result[key] = Series(key, "host")
    return result


def series_for(trace: Trace, window: Window) -> dict[str, Series]:
    """Transpose once. Totals always require the full, explicit selection on one row."""
    series = _seed(trace)
    last = {}
    count = len(trace.header.targets)
    for row in trace.samples:
        prior = last.get(row.source)
        for key, number in row.values.items():
            if key not in series:
                series[key] = Series(key, row.source)
            signal = series[key]
            point = _point(row, prior, window, signal, number)
            if point:
                signal.points.append(point)
        if count:
            for key, amounts in _totals(row).items():
                if key not in series:
                    series[key] = Series(key, row.source)
                signal = series[key]
                total = math.fsum(amounts)
                point = _point(row, prior, window, signal, total)
                if point and len(amounts) == count:
                    signal.points.append(point)
                elif point:
                    signal.partials.append(Partial(point.end, total, len(amounts)))
        last[row.source] = row
    return series


def references(items: list[str], signals: dict[str, Series]) -> dict[str, float]:
    """Parse one finite native-unit reference per observed subject and selected window."""
    if len(items) > 64:
        raise ValueError("use at most 64 reference lines")
    parsed = {}
    for item in items:
        key, _, raw = item.partition("=")
        if key not in signals or key in parsed:
            raise ValueError("use one reference per channel listed in the report")
        match = re.fullmatch(r"([0-9]{1,21}(?:\.[0-9]{1,12})?)\s*([A-Za-z%/ ]*)", raw)
        unit = METRICS[signals[key].metric].unit
        if not match or match[2] not in ("", unit):
            raise ValueError(f"expected a non-negative number in {unit}")
        number = float(match[1])
        if number > (100 if unit == "%" else 1e20):
            raise ValueError("reference out of range")
        parsed[key] = number
    return parsed


def group_key(series: Series) -> tuple[str, str, str]:
    """Overlay only corresponding process/device channels with one source and unit."""
    scope, metric = series.key.split("/")
    if scope == "machine" or scope == "sum":
        device = ""
    elif scope.startswith("pid."):
        device = scope.split(".", 2)[2] if scope.count(".") > 1 else ""
    else:
        device = scope.removeprefix("sum.")
    return series.source, device, metric
