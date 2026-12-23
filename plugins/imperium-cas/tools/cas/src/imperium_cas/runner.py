"""Runs the calculations of one request, each in a fresh worker (front side, no SymPy).

At most `WORKERS` run at once (fewer cores: that many), and the whole call ends after
`CALL_SECONDS`. A calculation that had not started by then is `not_run`; one that was running
and had its own time left is `call_ended`; one that used up its own allowance is `limit`.
"""

import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor

from .pool import Limits, Pool, PosixSpawner, Spawner, WindowsSpawner, error

CALL_SECONDS = 100.0
WORKERS = 4
# The only variable a worker gets, and only on Windows, where Python's own start may need it.
PASSED_ON = ("SYSTEMROOT",)
BROKER = "IMPERIUM_CAS_BROKER"


def worker_count() -> int:
    return max(1, min(WORKERS, os.cpu_count() or 1))


def broker_is_set() -> bool:
    return BROKER in os.environ


def standalone_spawner() -> Spawner:
    """Unix: an empty environment. Windows: the front's own Job Objects."""
    if sys.platform != "win32":
        return PosixSpawner()
    return WindowsSpawner(env={name: os.environ[name] for name in PASSED_ON if name in os.environ})


def single_use_pools(spawner: Spawner, limits: Limits | None = None):
    """A pool for each calculation, which starts one worker and no spare."""

    def make(calculation: dict) -> Pool:
        return Pool(spawner, limits, spare=False)

    return make


def run_batch(
    calculations: list[dict],
    make_pool,
    call_seconds: float = CALL_SECONDS,
    workers: int | None = None,
) -> list[dict]:
    """The reply to each calculation, in the order of the request."""
    ends = time.monotonic() + call_seconds

    def one(calculation: dict) -> dict:
        started = time.monotonic()
        if started >= ends:
            return error("not_run", "never started, the call's time ran out; send it again")
        pool = make_pool(calculation)
        try:
            request = {"tool": calculation["function"], "args": calculation["args"]}
            reply = pool.call(request, received=started, ends=ends)
        finally:
            pool.close()
        cut_short = ends < started + pool.limits.wall_seconds
        if cut_short and reply.get("limit") == "wall clock":
            return error(
                "call_ended", "the call's time ran out while this ran; send it again alone"
            )
        return reply

    with ThreadPoolExecutor(workers or worker_count()) as threads:
        return list(threads.map(one, calculations))
