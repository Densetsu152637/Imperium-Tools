"""Independent, bounded Windows counter readers owned by the foreground capture."""

from collections.abc import Callable, Iterator
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from dataclasses import dataclass, field
from queue import Empty, Full, Queue
from threading import Event
from time import monotonic

from .schedule import Sample


@dataclass(frozen=True, slots=True)
class Reading:
    """Fresh optional values and scoped failure reasons, without carry-forward."""

    values: dict[str, float]
    issues: dict[str, str] = field(default_factory=dict)


@dataclass(frozen=True, slots=True)
class Source:
    """A source's minimum interval and a factory tied to its sampling thread."""

    name: str
    period_ms: int
    open_reader: Callable[[ExitStack], Callable[[], Reading]]


def windows_sources(interval_ms: int, active: Callable[[], set[int]], os_only: bool) -> list[Source]:
    """Use Windows counters and, unless excluded, direct system display-driver APIs."""
    from .pdh import PdhReader

    from .wddm import WddmReader

    slow = max(1000, interval_ms)
    result = [Source("pdh", slow, lambda stack: PdhReader(stack, active).read)]
    result.append(Source("wddm", interval_ms, lambda stack: WddmReader(stack).read))
    if not os_only:
        from .nvidia import NvApi, Nvml

        result.extend([
            Source("nvapi", slow, lambda stack: NvApi(stack).read),
            Source("nvml", max(500, interval_ms), lambda stack: Nvml(stack).read),
        ])
    return result


class Background:
    """At most one in-flight call per source. A dropped row creates a visible slot gap."""

    def __init__(self, sources: list[Source], start: float, stack: ExitStack):
        self.start = start
        self.stop = Event()
        self.queues = [Queue(maxsize=4) for _ in sources]
        pool = stack.enter_context(ThreadPoolExecutor(max_workers=max(1, len(sources))))
        # Stop workers and join before closing the process handles they consult.
        stack.callback(self.stop.set)
        self.futures = [pool.submit(self._worker, source, queue)
                        for source, queue in zip(sources, self.queues, strict=True)]

    def _worker(self, source: Source, queue: Queue[Sample]) -> None:
        period = source.period_ms / 1000
        with ExitStack() as resources:
            try:
                read = source.open_reader(resources)
            except (OSError, AttributeError):
                elapsed = monotonic() - self.start
                queue.put_nowait(Sample(source.name, int(elapsed / period), elapsed, 0, {},
                                       {source.name: "unavailable"}))
                return
            slot = -1
            while not self.stop.is_set():
                began = monotonic()
                elapsed = began - self.start
                slot = max(slot + 1, int(elapsed / period))
                try:
                    point = read()
                except (OSError, ValueError):
                    point = Reading({}, {source.name: "unavailable"})
                span = monotonic() - began
                try:
                    queue.put_nowait(Sample(source.name, slot, elapsed, span,
                                            point.values, point.issues))
                except Full:
                    pass  # Slot indices disclose exactly where samples were dropped.
                while (remaining := began + period - monotonic()) > 0:
                    if self.stop.wait(remaining):
                        return

    def drain(self) -> Iterator[Sample]:
        """Return available rows in per-source order without blocking the host."""
        for queue in self.queues:
            for _ in range(queue.maxsize):
                try:
                    yield queue.get_nowait()
                except Empty:
                    break

    def finish(self) -> Iterator[Sample]:
        """Stop readers, surface unexpected errors and return their last available rows."""
        self.stop.set()
        for future in self.futures:
            future.result()
        yield from self.drain()
