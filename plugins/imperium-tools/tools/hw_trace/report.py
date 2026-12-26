"""Portable, standalone HTML output with local styles and no executable content."""

from argparse import Namespace
from collections import Counter, defaultdict
from collections.abc import Iterator
from html import escape
from pathlib import Path

from .charts import Panel, chart, fmt
from .metrics import METRICS, SOURCES
from .series import Series, Window, group_key, references, series_for, time_range
from .storage import Trace, create, load

_SECTIONS = {
    "compare": "Compare",
    "cpu": "Processors",
    "gpu": "Graphics",
    "disk": "Drives",
}
_REASONS = {
    "denied": "Access denied",
    "exited": "Process exited or already gone",
    "reused": "PID reassigned",
    "topology": "Device or processor set changed",
    "groups": "Multiple processor groups, CPU share unavailable",
    "reset": "Counter reset or missing baseline",
    "partial": "Some readings unavailable",
    "baseline": "Waiting for a second sample",
    "unavailable": "Source unavailable",
    "missed": "Missed sampling deadline",
    "capacity": "PID shares exceeded capacity, interval excluded",
    "stale": "Source read took too long, readings excluded",
}


def _styles() -> str:
    stylesheet = Path(__file__).with_name("report.css").read_text(encoding="utf-8")
    # Local selectors keep checkboxes independent across all panels, without JS.
    filters = "\n".join(
        f"article:has(.toggle{i} input:not(:checked)) .line{i} {{ display: none; }}"
        for i in range(18)
    )
    return f"<style>{stylesheet}\n{filters}</style>"


def _intro(trace: Trace, window: Window) -> str:
    header = trace.header
    platform = "Windows" if header.platform == "win32" else "Linux"
    start = escape(header.started.replace("T", " "))
    status = "Complete" if trace.status == "complete" else f"Partial · {trace.status}"
    count = len(header.targets)
    return (
        '<header><div class="kicker">Imperium Tools / Performance</div>'
        '<h1>Hardware trace</h1>'
        f'<p class="stamp">{platform} · {start}</p>'
        '<dl class="facts">'
        f'<div><dt>Range</dt><dd>{window.start:.3f}–{window.stop:.3f} s</dd></div>'
        f'<div><dt>Host interval</dt><dd>{header.periods["host"]} ms</dd></div>'
        f'<div><dt>Selected PIDs</dt><dd>{count}</dd></div>'
        f'<div><dt>Capture</dt><dd>{status}</dd></div>'
        '</dl></header>'
    )


def _controls() -> str:
    items = {"all": "All", **_SECTIONS}
    buttons = "".join(
        f'<label><input type="radio" name="section" id="view-{key}"'
        f'{" checked" if key == "all" else ""}>{label}</label>' for key, label in items.items()
    )
    return (
        '<fieldset class="filters"><legend>Show charts</legend>'
        f'{buttons}</fieldset>'
        '<p>Toggle lines in each legend. The vertical scale stays fixed. '
        'Time is measured from capture start. To narrow the range, render again with '
        '<code>--from</code> and <code>--to</code> in seconds.</p>'
    )


def _source_rows(trace: Trace) -> str:
    counts = Counter(row.source for row in trace.samples)
    periods = trace.header.periods
    maxima = defaultdict(float)
    for row in trace.samples:
        maxima[row.source] = max(maxima[row.source], row.span * 1000)
    items = []
    for key, name in SOURCES.items():
        if key in periods:
            detail = f"{periods[key]} ms · {counts[key]} reads · longest {fmt(maxima[key])} ms"
        else:
            detail = "Disabled or outside platform coverage"
        items.append(f"<li><b>{name}</b> · {detail}</li>")
    return "<ul>" + "".join(items) + "</ul>"


def _problems(trace: Trace) -> str:
    first = {}
    counts = Counter()
    omitted = 0
    for row in trace.samples:
        for key, status in row.issues.items():
            identity = row.source, key, status
            if identity in first or len(first) < 60:
                first.setdefault(identity, row.elapsed)
                counts[identity] += 1
            else:
                omitted += 1
    if not counts:
        return "<p>No explicit source errors recorded.</p>"
    items = []
    for (source, key, status), when in first.items():
        count = counts[source, key, status]
        items.append(
            f"<li>{when:.3f} s · {SOURCES[source]} / {escape(key)} · "
            f"{_REASONS[status]} · {count} observations</li>"
        )
    more = f"<p>{omitted} further issues in trace.</p>" if omitted else ""
    return "<ul>" + "".join(items) + "</ul>" + more


def _coverage(trace: Trace) -> str:
    observed = {key.split("/")[1] for row in trace.samples for key in row.values}
    absent = [m.title for key, m in METRICS.items() if key not in observed]
    missing = ", ".join(absent) or "None"
    rates = ", ".join(f"{rate} MT/s" for rate in trace.header.configured_mt)
    return (
        '<details class="health"><summary>Coverage and sources</summary>'
        f'<p>Configured memory modules · {rates or "unavailable"}. Live RAM clock unavailable. '
        'Transfer rates describe configuration only.</p>'
        '<h3>Full capture</h3>'
        f'{_source_rows(trace)}<h3>Counter families with no readings</h3><p>{escape(missing)}</p>'
        '<h3>First occurrence of each issue</h3>'
        f'{_problems(trace)}'
        '<p>Check Windows counter availability, device support and process permissions. '
        'OS-only captures skip NVIDIA driver queries. GPU adapter numbers from different '
        'drivers are independent. A driver may average over its own sampling window.</p>'
        '</details>'
    )


def _section(signal: Series) -> str:
    _, device, metric = group_key(signal)
    if not device:
        return "compare"
    if metric.startswith("disk_"):
        return "disk"
    if metric in ("cpu", "clock", "reported_clock", "cpu_power"):
        return "cpu"
    return "gpu"


def _signal_order(signal: Series) -> tuple[int, str]:
    if signal.key.startswith("sum"):
        return (1, signal.key)
    if signal.key.startswith("pid."):
        return (2, signal.key)
    return (0, signal.key)


def _section_body(name: str, signals: list[Series], panel: Panel) -> Iterator[str]:
    groups = defaultdict(list)
    for signal in signals:
        groups[group_key(signal)].append(signal)
    yield f'<section class="{name}"><h2>{_SECTIONS[name]} <small>{len(groups)} charts</small></h2>'
    if not groups:
        yield "<p>No counters recorded. Check Coverage and sources for availability.</p>"
    if name == "compare" and panel.pid_count:
        yield (
            "<p>SUM needs all selected PIDs at the same observation. Summed resident memory "
            "can count shared pages more than once. Process I/O includes non-disk traffic.</p>"
        )
    if name == "gpu":
        yield (
            "<p>Windows GPU activity follows the busiest measured engine. Individual engines "
            "are separate. Summed PID memory may count shared allocations repeatedly. "
            "Reference power is a percentage, separate from measured watts.</p>"
        )
    partitions = defaultdict(list)
    for (_, _, metric), members in groups.items():
        partitions[metric].append(members)
    # Prefer measured frequency over the power manager's nominal reading.
    for metric in sorted(partitions, key=lambda name: name == "reported_clock"):
        partitions_for_metric = partitions[metric]
        if name != "compare":
            yield (f'<details><summary>{escape(METRICS[metric].title)} · '
                   f'{len(partitions_for_metric)} charts</summary><div class="cards">')
        for members in partitions_for_metric:
            yield chart(sorted(members, key=_signal_order), panel)
        if name != "compare":
            yield "</div></details>"
    yield "</section>"


def render(trace: Trace, window: Window, expected: list[str]) -> Iterator[str]:
    """Emit a bounded static document. All trace-controlled labels are validated and escaped."""
    signals = series_for(trace, window)
    targets = references(expected, signals)
    counts = Counter(row.source for row in trace.samples if window.includes(row.elapsed))
    panel = Panel(window, targets, len(trace.header.targets), counts)
    yield (
        '<!doctype html><html lang="en"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width,initial-scale=1">'
        '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; '
        'style-src \'unsafe-inline\'; base-uri \'none\'; form-action \'none\'">'
        f'<title>Hardware trace</title>{_styles()}</head><body><main>'
    )
    yield _intro(trace, window)
    yield _coverage(trace)
    yield _controls()
    for name in _SECTIONS:
        members = [s for s in signals.values() if _section(s) == name]
        yield from _section_body(name, members, panel)
    yield (
        '<footer>Interval means weight elapsed time, prorating at range edges. '
        'Gauge means count observed points. Gaps and partial totals are excluded. '
        'Dashes show your targets. Reopen the original trace to change them.</footer>'
        '</main></body></html>'
    )


def report(args: Namespace) -> None:
    """Validate input and expectation keys before creating the exclusive report file."""
    trace = load(args.trace)
    window = time_range(trace, args.start, args.stop)
    chunks = render(trace, window, args.expect)
    head = next(chunks)
    with create(args.out) as stream:
        stream.write(head.encode("utf-8"))
        for part in chunks:
            stream.write(part.encode("utf-8"))
