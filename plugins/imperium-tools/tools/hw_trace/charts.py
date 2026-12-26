"""Script-free SVG plots with HTML labels that stay readable on narrow viewports."""

from dataclasses import dataclass
from html import escape
from math import ceil, floor, log10

from .metrics import METRICS, SOURCES
from .series import Series, Stats, Window, group_key, statistics


@dataclass(frozen=True, slots=True)
class Panel:
    """The same time scale and reference map for every graph in the report."""

    window: Window
    expected: dict[str, float]
    pid_count: int
    counts: dict[str, int]


def fmt(value: float) -> str:
    """Compact a measured value without displaying a tiny positive number as zero."""
    if abs(value) >= 1e7 or 0 < abs(value) < 0.01:
        return f"{value:.3g}"
    return f"{value:,.2f}".rstrip("0").rstrip(".")


def _ceiling(peak: float, unit: str) -> float:
    if peak <= 0:
        return 1
    step = 10 ** max(-12, floor(log10(peak)) - 1)
    top = ceil(peak / step) * step
    return min(100, top) if unit == "%" and peak <= 100 else top


def _number(value: float) -> str:
    return f"{value:.2f}".rstrip("0").rstrip(".")


def _geometry(signal: Series, window: Window, ceiling: float) -> str:
    def x(when):
        return _number(1000 * (when - window.start) / (window.stop - window.start))

    path = []
    previous = None
    for point in signal.points:
        linked = previous is not None and point.slot == previous + 1
        y = _number(200 * (1 - point.value / ceiling))
        command = "L" if linked else "M"
        path.append(f"{command}{x(point.begin)} {y}")
        if signal.interval:
            path.append(f"H{x(point.end)}")
        elif not linked:
            path.append("h0.01")  # Render an isolated sample with the round line cap.
        previous = point.slot
    return "".join(path)


def _subject(signal: Series) -> str:
    scope = signal.key.split("/")[0]
    if scope.startswith("pid."):
        return f"PID {scope.split('.')[1]}"
    if scope == "sum" or scope.startswith("sum."):
        return "SUM"
    return "Machine" if scope == "machine" else "Device"


def _plot(signals: list[Series], panel: Panel, top: float, label: str) -> str:
    window = panel.window
    paths = ['<path class="grid" d="M0 0H1000M0 100H1000M0 200H1000M250 0V200M500 0V200M750 0V200"/>']
    for index, signal in enumerate(signals):
        style = f'tone{index % 6} stroke{index % 5} line{index}'
        if signal.points:
            geometry = _geometry(signal, window, top)
            paths.append(f'<path class="actual {style}" d="{geometry}"/>')
        if signal.key in panel.expected:
            y = _number(200 * (1 - panel.expected[signal.key] / top))
            paths.append(f'<path class="reference line{index} tone{index % 6}" d="M0 {y}H1000"/>')
    ticks = (window.start, (window.start + window.stop) / 2, window.stop)
    axis = "".join(f"<span>{n:.3f} s</span>" for n in ticks)
    return (
        '<div class="plot"><div class="vertical" aria-hidden="true">'
        f'<span>{fmt(top)}</span><span>{fmt(top / 2)}</span><span>0</span></div>'
        '<svg viewBox="0 0 1000 200" preserveAspectRatio="none" role="img" '
        f'aria-label="{escape(label)} against elapsed seconds. Values follow the chart.">'
        f'<title>{escape(label)}</title>{"".join(paths)}</svg>'
        f'<div class="horizontal">{axis}</div></div>'
    )


def _coverage(signal: Series, stats: Stats, panel: Panel) -> str:
    if signal.interval:
        length = panel.window.stop - panel.window.start
        return f"{fmt(stats.covered)} s observed · {fmt(100 * stats.covered / length)}% coverage"
    return f"{len(signal.points)} of {panel.counts[signal.source]} observations"


def _gaps(signal: Series) -> str:
    gaps = []
    for left, right in zip(signal.points, signal.points[1:]):
        if right.slot != left.slot + 1:
            gaps.append(f"{left.end:.3f}–{right.begin:.3f} s")
    if not gaps:
        return ""
    suffix = f" and {len(gaps) - 3} more" if len(gaps) > 3 else ""
    return f'<p class="notice">Gaps · {", ".join(gaps[:3])}{suffix}</p>'


def _summary(signal: Series, stats: Stats | None, index: int, panel: Panel) -> str:
    label = escape(_subject(signal))
    unit = METRICS[signal.metric].unit
    expected = panel.expected.get(signal.key)
    body = [
        f'<div class="summary tone{index % 6}"><label class="toggle{index}">'
        f'<input type="checkbox" checked><svg viewBox="0 0 40 12" aria-hidden="true">'
        f'<path class="actual stroke{index % 5}" d="M2 6H38"/></svg>{label}</label>',
        f'<code>{escape(signal.key)}</code>',
    ]
    if stats:
        body.extend([
            f'<strong>{fmt(stats.mean)} {unit}</strong> mean',
            f'<div>Low {fmt(stats.low)} · peak {fmt(stats.peak)} at {stats.peak_at:.3f} s</div>',
            f'<div>{_coverage(signal, stats, panel)}</div>',
            _gaps(signal),
        ])
    else:
        body.append('<p class="notice">No readings in this range</p>')
    if expected is not None:
        body.append(f'<p class="expected">Dashed target · {fmt(expected)} {unit}</p>')
        if stats:
            sign = "+" if stats.mean > expected else ""
            difference = "percentage points" if unit == "%" else unit
            body.append(f"<div>Mean difference {sign}{fmt(stats.mean - expected)} {difference}</div>")
        else:
            body.append("<div>Comparison unavailable</div>")
    if signal.partials:
        first = signal.partials[0]
        body.append(
            f'<p class="notice">{len(signal.partials)} partial totals excluded. '
            f'First at {first.when:.3f} s · {fmt(first.amount)} {unit} '
            f'from {first.count}/{panel.pid_count} PIDs.</p>'
        )
    return "".join(body) + "</div>"


def _device_label(device: str) -> str:
    if not device:
        return ""
    return escape(device.replace(".", " · ").replace("gpu", "GPU").replace("core", "CPU"))


def chart(signals: list[Series], panel: Panel) -> str:
    """Render comparable scopes together. Additive totals remain separate from individuals."""
    source, device, key = group_key(signals[0])
    metric = METRICS[key]
    stats = [statistics(signal) for signal in signals]
    peaks = [item.peak for item in stats if item]
    top = _ceiling(max(peaks + [panel.expected.get(s.key, 0) for s in signals]), metric.unit)
    title = f"{metric.title} ({metric.unit})"
    subject = _device_label(device)
    summaries = "".join(
        _summary(signal, stats[index], index, panel) for index, signal in enumerate(signals)
    )
    chart_svg = _plot(signals, panel, top, title)
    return (
        '<article><div class="kicker">'
        f'{SOURCES[source]}{" · " if subject else ""}{subject}</div>'
        f'<h3>{escape(title)}</h3>{chart_svg}<div class="summaries">{summaries}</div></article>'
    )
