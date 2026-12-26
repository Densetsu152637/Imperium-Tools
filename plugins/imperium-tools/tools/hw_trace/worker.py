"""Private isolated interpreter for optional, potentially blocking Windows calls."""

import json
import os
import sys
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from dataclasses import asdict
from pathlib import Path
from threading import Event, Lock, Thread

if not __package__:
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from hw_trace.providers import Session, sample_source, windows_sources
from hw_trace.schedule import Sample
from hw_trace.storage import DONE, MAX_LINE
from hw_trace.windows import pinned_processes


def _stop_on_eof(stop: Event) -> None:
    # A dedicated descriptor avoids a buffered stdin lock during interpreter shutdown.
    try:
        os.read(sys.stdin.fileno(), 1)
    finally:
        stop.set()


def _run() -> None:
    message = sys.stdin.buffer.readline(4097)
    if not message.endswith(b"\n") or len(message) > 4096:
        raise ValueError("invalid recorder initialization")
    config = json.loads(message)
    stop = Event()
    send = Lock()

    def send_line(message: dict) -> None:
        data = (json.dumps(message, separators=(",", ":"), allow_nan=False) + "\n").encode()
        if len(data) > MAX_LINE:
            raise ValueError("provider record exceeds capture budget")
        with send:
            if sys.stdout.buffer.write(data) != len(data):
                raise OSError("short worker write")
            sys.stdout.buffer.flush()

    def emit(row: Sample) -> None:
        send_line(asdict(row))

    start = config["start"]
    session = Session(start, start + config["duration_ms"] / 1000, stop, emit)
    Thread(target=_stop_on_eof, args=(stop,), daemon=True).start()
    with ExitStack() as resources:
        # Reopen only requested start tokens. No foreground process handle is inherited.
        active = pinned_processes(config["targets"], resources)
        sources = windows_sources(config["interval_ms"], active, config["os_only"])
        pool = resources.enter_context(ThreadPoolExecutor(max_workers=len(sources)))
        futures = [pool.submit(sample_source, source, session) for source in sources]
        for future in futures:
            future.result()
        # Every source has stopped and released its driver. Only the exit of this process is left, which can
        # take long on a busy machine, so a slow exit does not make the recording partial.
        send_line(DONE)


if __name__ == "__main__":
    _run()
