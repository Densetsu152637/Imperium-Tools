"""The front ends when the process that started it is killed."""

import subprocess
import sys
from pathlib import Path

SOURCE = Path(__file__).parents[2] / "plugins" / "imperium-cas" / "tools" / "cas" / "src"
FRONT = """
import sys, time
sys.path.insert(0, sys.argv[1])
from imperium_cas import parent
assert parent.watch() is not None
print("watching", flush=True)
time.sleep(60)
"""
# Stands for the Node entry: it names itself as the parent of the front it starts.
ENTRY = """
import os, subprocess, sys
env = {**os.environ, "IMPERIUM_CAS_PARENT": str(os.getpid())}
subprocess.run([sys.executable, "-c", sys.argv[1], sys.argv[2]], env=env)
"""


def test_killing_the_parent_ends_the_front():
    command = [sys.executable, "-c", ENTRY, FRONT, str(SOURCE)]
    entry = subprocess.Popen(command, stdout=subprocess.PIPE)  # noqa: S603 - our own two scripts
    try:
        assert entry.stdout.readline().strip() == b"watching"
        entry.kill()
        # The front holds the pipe: it ends only when the front is gone, long before its sleep.
        try:
            left = entry.communicate(timeout=20)[0]
        except subprocess.TimeoutExpired:
            left = None
        assert left == b"", "the front outlived the process that started it"
    finally:
        entry.kill()
