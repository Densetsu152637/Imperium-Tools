"""Controlled subprocess for ownership tests. No native APIs or machine counters."""

import json
import sys
import time

config = json.loads(sys.stdin.buffer.readline(4096))
mode = config["targets"]["8"]
# An explicit handshake makes each test exercise the intended blocking phase.
print(json.dumps({"source": "pdh", "slot": 0, "elapsed": 0, "span": 0, "values": {}, "issues": {}}),
      flush=True)
if mode == "1":  # Stalled initialization.
    time.sleep(30)
if mode == "2":  # Stalled read in the middle of a row.
    sys.stdout.write('{"source":')
    sys.stdout.flush()
    time.sleep(30)
sys.stdin.buffer.read(1)
if mode == "3":  # Stalled cleanup following the stop request.
    time.sleep(30)
if mode == "6":  # Everything sent, but slow to release its resources and exit.
    print(json.dumps({"done": True}), flush=True)
    time.sleep(30)
if mode == "5":  # Crash after a partial IPC message.
    sys.stdout.write('{"source":')
    sys.stdout.flush()
