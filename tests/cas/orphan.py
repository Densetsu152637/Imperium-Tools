"""A front to be killed: it starts one busy worker, prints the worker's PID and waits."""

import os
import sys
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE)]

import support  # noqa: E402
from support import SRC, make_spawner  # noqa: E402

sys.path.insert(0, str(SRC))

from imperium_cas.framing import REPLY_CAP, REQUEST_CAP, encode_frame, read_frame  # noqa: E402
from imperium_cas.pool import Limits  # noqa: E402


def main() -> None:
    # The test's own environment names the packages; this interpreter has none.
    support.worker_env = lambda: dict(os.environ)
    spawner = make_spawner("spin.py")
    proc = spawner.spawn(Limits(cpu_seconds=int(sys.argv[1])))
    read_frame(proc.stdout, REPLY_CAP)
    spawner.arm(proc)
    proc.stdin.write(encode_frame({"spin": sys.argv[2:] != ["idle"]}, REQUEST_CAP))
    proc.stdin.close()
    print(proc.pid, flush=True)
    time.sleep(600)


main()
