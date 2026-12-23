"""One test for each protection that no other single test names (see `protections.json`).

`removal.py` removes each protection in a copy of the tool and requires its test to fail by
its own assertion, so these use plain asserts and never error out when the protection is gone.
"""

import json
import threading

import removal
from imperium_cas import format as formats
from imperium_cas.build import checked_name
from imperium_cas.cli import execute
from imperium_cas.framing import REPLY_CAP, REQUEST_CAP, encode_frame, read_frame
from imperium_cas.parse import parse
from imperium_cas.pool import Limits, Pool
from imperium_cas.runner import single_use_pools
from support import CONFINEMENT, WORKER_TIMEOUT, isolated_spawner, make_spawner, spawn_worker


def raised(function, *args, **kwargs) -> str:
    """The name of the exception the call raises, or nothing."""
    try:
        function(*args, **kwargs)
    except Exception as exc:  # noqa: BLE001 - the test says which one it must be
        return type(exc).__name__
    return ""


def one_result(function: str, **args) -> dict:
    """The result of one calculation through the command."""
    calculations = [{"id": "a", "function": function, "args": args}]
    data = json.dumps({"schema": "cas-request/1", "calculations": calculations}).encode()
    make_pool = single_use_pools(isolated_spawner(), Limits(wall_seconds=60))
    _, out, _ = execute(["run", "--json"], lambda: data, CONFINEMENT, make_pool)
    return json.loads(out)["results"][0]


def test_a_name_that_is_not_an_identifier_is_refused():
    assert raised(checked_name, "a.b", "the variable") == "BuildError"


def test_a_function_outside_the_table_is_refused():
    assert raised(parse, "exec(1)") == "ParseError"


def test_a_function_refuses_what_the_guard_refuses():
    found = one_result("evaluate", expression="10^200000")
    assert found.get("category") == "guard", str(found)[:200]


def test_an_expansion_over_the_estimate_is_refused():
    found = one_result("expand", expression="(x + y + z)^200")
    assert found.get("category") == "guard", str(found)[:200]


def test_a_result_over_the_output_cap_is_refused():
    huge = "1" * (formats.OUTPUT_CAP + 1)
    assert raised(formats.result, 1, "number", text=huge, latex_text="") == "MathError"


def test_a_worker_answers_one_request_only():
    proc = spawn_worker("--cpu-seconds", "15", "--memory-mib", "1024")
    assert read_frame(proc.stdout, REPLY_CAP)["ready"]
    call = encode_frame({"tool": "simplify", "args": {"expression": "1"}}, REQUEST_CAP)
    proc.stdin.write(call + call)
    proc.stdin.close()
    out = proc.stdout.read()
    proc.wait(WORKER_TIMEOUT)
    proc.stdout.close()
    proc.stderr.close()
    first = 4 + int.from_bytes(out[:4], "big")
    assert len(out) == first, "a second reply"


def test_a_worker_that_hangs_is_stopped_at_the_wall_clock():
    pool = Pool(make_spawner("sleep.py"), Limits(wall_seconds=3), spare=False)
    found: dict = {}
    thread = threading.Thread(target=lambda: found.update(pool.call({}, call_id=1)), daemon=True)
    thread.start()
    thread.join(20)
    hung = thread.is_alive()
    pool.cancel(1)
    pool.close()
    assert not hung and found.get("limit") == "wall clock", found


def test_the_table_and_the_list_must_match():
    entries = [{"id": "P1", "protection": "names", "systems": ["linux"]}]
    assert removal.missing(entries, "| P1 | names | linux |") == []
    assert len(removal.missing(entries, "| P1 | names | linux, windows |")) == 1
    assert len(removal.missing(entries, "")) == 1
