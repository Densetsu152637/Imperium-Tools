"""One owned interpreter isolates blocking drivers. The foreground never awaits a full row."""

import ctypes as c
import json
import os
import subprocess
import sys
from collections import deque
from collections.abc import Callable, Iterator
from contextlib import ExitStack, suppress
from pathlib import Path
from time import monotonic, sleep
from typing import BinaryIO

from .schedule import Sample
from .storage import DONE, MAX_LINE, Header, LimitExceeded

_PROGRAM = Path(__file__).resolve().with_name("worker.py")
_GRACE = 5.0
_KILL_WAIT = 10.0  # A busy machine can need seconds to end a killed process.
_CHUNK = 65536


def _available(stream: BinaryIO) -> Callable[[], int]:
    """Bound each raw read by the bytes already available from the sole writer."""
    if os.name != "nt":
        import select

        return lambda: _CHUNK if select.select([stream], [], [], 0)[0] else 0

    import msvcrt

    handle = msvcrt.get_osfhandle(stream.fileno())
    kernel = c.WinDLL("kernel32.dll", use_last_error=True, winmode=0x00000800)
    peek = kernel.PeekNamedPipe
    peek.argtypes = [c.c_void_p, c.c_void_p, c.c_uint32, c.c_void_p, c.c_void_p, c.c_void_p]
    peek.restype = c.c_int

    def pending() -> int:
        count = c.c_uint32()
        if peek(handle, None, 0, None, c.byref(count), None):
            return min(count.value, _CHUNK)
        if c.get_last_error() in (109, 233):  # Child closed the pipe.
            return 0
        raise OSError("failed to inspect worker pipe")

    return pending


def _spawn() -> subprocess.Popen[bytes]:
    # Without SystemDrive, Windows itself can create a folder named %SystemDrive% in the worker's folder.
    names = ("SystemRoot", "SystemDrive", "WINDIR", "TEMP", "TMP")
    environment = {name: os.environ[name] for name in names if name in os.environ}
    return subprocess.Popen(
        [sys.executable, "-I", "-B", "-S", str(_PROGRAM)],
        stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
        cwd=_PROGRAM.parent, env=environment, bufsize=0, close_fds=True,
        creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0,
        start_new_session=os.name != "nt",
    )


class ProviderWorker:
    """Own the interpreter, pipes and bounded staging queue until explicit reaping."""

    def __init__(self, header: Header, stack: ExitStack, on_leftover: Callable[[int], None]):
        """`on_leftover` receives the PID of a worker that is still running when `close` gives up."""
        self.header = header
        self.on_leftover = on_leftover
        self.rows = deque()
        self.partial = bytearray()
        self.status = None
        self.is_done = False
        self.process = None
        self.available = lambda: 0
        if "pdh" in header.periods:
            self.process = _spawn()
            stack.callback(self.close)
            self.available = _available(self.process.stdout)

    def start(self, now: float) -> None:
        """Send private start tokens over stdin only. Keep that pipe open as the stop signal."""
        if self.process is None:
            return
        config = {
            "targets": self.header.targets,
            "start": now,
            "duration_ms": self.header.duration_ms,
            "interval_ms": self.header.periods["host"],
            "os_only": "nvapi" not in self.header.periods,
        }
        message = (json.dumps(config) + "\n").encode()
        if len(message) > 4096 or self.process.stdin.write(message) != len(message):
            raise OSError("cannot initialize provider worker")

    def _pump(self) -> None:
        # Never read a complete framed message in one blocking call. The worker can
        # crash or stall after writing an arbitrary prefix, even during shutdown.
        for _ in range(32):
            size = self.available()
            if not size:
                return
            data = os.read(self.process.stdout.fileno(), size)
            if not data:
                return
            self.partial.extend(data)
            while (end := self.partial.find(b"\n")) >= 0:
                if end >= MAX_LINE or len(self.rows) >= 32:
                    raise LimitExceeded("provider staging limit")
                record = json.loads(self.partial[:end])
                del self.partial[:end + 1]
                if record == DONE:
                    self.is_done = True
                    continue
                if not isinstance(record, dict) or record.keys() != Sample.__annotations__.keys():
                    raise ValueError("unexpected provider row")
                self.rows.append(Sample(**record))
            if len(self.partial) >= MAX_LINE:
                raise LimitExceeded("oversized provider record")

    def wait(self, seconds: float) -> None:
        """Drain the output pipe between host deadlines without scheduling extra host reads."""
        if self.process is None:
            sleep(seconds)
            return
        until = monotonic() + seconds
        while monotonic() < until:
            self._pump()
            sleep(max(0, min(0.025, until - monotonic())))

    def drain(self) -> Iterator[Sample]:
        """Return only complete rows, with no wait on an incomplete message."""
        if self.process is not None:
            self._pump()
        while self.rows:
            yield self.rows.popleft()

    def close(self) -> None:
        """Signal cancellation, then terminate and reap just this worker on its deadline.

        Once the worker has said that its sources have stopped, a slow exit does not make the recording
        partial: a busy machine can need many seconds for it. A worker that outlives the deadline
        is reported.
        """
        process = self.process
        if process is None:
            return
        try:
            process.stdin.close()
            until = monotonic() + _GRACE
            while process.poll() is None:
                self._pump()
                if monotonic() >= until:
                    self.status = None if self.is_done else "timeout"
                    return
                sleep(0.01)
            self._pump()
            if process.returncode or self.partial:
                self.status = "worker-error"
        finally:
            # No Popen context manager or non-daemon reader thread can join a
            # second time. Closing the only writer also discards a torn IPC tail.
            try:
                if process.poll() is None:
                    # Windows can refuse to kill a process that is already ending.
                    with suppress(OSError):
                        process.kill()
                    with suppress(subprocess.TimeoutExpired):
                        process.wait(timeout=_KILL_WAIT)
            finally:
                self.process = None
                process.stdout.close()
                if process.poll() is None:  # Also after Ctrl+C during the wait.
                    self.on_leftover(process.pid)
