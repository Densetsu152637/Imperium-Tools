"""The command in its own process, with workers found without installing the package.

`run_front.py [--break] run|functions ...`: the real `imperium_cas.__main__`, so the Landlock
rule and the exit status are the production ones. `--break` makes the batch raise.
"""

import os
import runpy
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path[:0] = [str(HERE)]

from support import SRC, isolated_command  # noqa: E402

sys.path.insert(0, str(SRC))

from imperium_cas import runner  # noqa: E402


def broken(*args, **kwargs):
    raise RuntimeError("a front failure made by a test")


REAL = runner.standalone_spawner


def production(outer=None):
    """The real spawner, with only its command changed so the package is found."""
    spawner = REAL(outer)
    spawner.command[:] = isolated_command("imperium_cas.worker")
    return spawner


def main() -> None:
    os.chdir(HERE)
    if sys.argv[1:2] == ["--break"]:
        del sys.argv[1]
        runner.run_batch = broken
    runner.standalone_spawner = production
    runpy.run_module("imperium_cas.__main__", run_name="__main__")


main()
