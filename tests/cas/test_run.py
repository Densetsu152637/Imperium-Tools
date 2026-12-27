"""The one-call command: request, batch, output and exit statuses (`cli.execute`).

Calculations run in real single-use workers under `-I`, as `support.isolated_spawner` starts
them; only the limit cases use the test workers in `workers/`.
"""

import json
import os
import subprocess
import sys
import sysconfig
import threading
import time
import venv
from pathlib import Path

import pytest

from imperium_cas import cli, output, runner
from imperium_cas.parse import ParseError, dump, parse
from imperium_cas.pool import Limits, Pool
from imperium_cas.schemas import FUNCTION_SCHEMAS
from imperium_cas.tools import TOOLS
from support import CONFINEMENT, WORKER_TIMEOUT, isolated_spawner, make_spawner

HERE = Path(__file__).resolve().parent
EXPECTED = json.loads((HERE / "expected_calls.json").read_text(encoding="ascii"))
SHOWN = ("text", "latex", "kind", "domain", "note")
SPELLED_SIGNS = [
    ("Eq", "="),
    ("Ne", "!="),
    ("Lt", "<"),
    ("Le", "<="),
    ("Gt", ">"),
    ("Ge", ">="),
]


def calculation(name: str, function: str, **args) -> dict:
    return {"id": name, "function": function, "args": args}


def request(*calculations: dict, **extra) -> bytes:
    body = {"schema": "cas-request/1", "calculations": list(calculations), **extra}
    return json.dumps(body).encode()


ONE = calculation("a", "simplify", expression="1 + 1")


def pools(limits: Limits | None = None):
    return runner.single_use_pools(isolated_spawner(), limits or Limits(wall_seconds=60))


def call(data: bytes, *flags: str, make_pool=None, **batch):
    return cli.execute(["run", *flags], lambda: data, CONFINEMENT, make_pool or pools(), **batch)


def no_worker(calculation: dict):
    raise AssertionError("a worker was asked for")


def results(out: str) -> dict:
    return {entry["id"]: entry for entry in json.loads(out)["results"]}


def test_the_functions_are_the_eleven():
    assert list(FUNCTION_SCHEMAS) == list(TOOLS)
    status, out, _ = cli.execute(["functions", "--json"], no_worker, CONFINEMENT)
    assert status == 0
    listed = json.loads(out)["functions"]
    assert [entry["name"] for entry in listed] == list(TOOLS)
    assert all(entry["input_schema"]["type"] == "object" for entry in listed)
    status, out, _ = cli.execute(["functions"], no_worker, CONFINEMENT)
    assert status == 0 and len(out.splitlines()) == 11


@pytest.mark.parametrize(
    "argv",
    [[], ["serve"], ["run", "--latex", "--latex"], ["run", "--file"], ["functions", "--latex"]],
)
def test_a_bad_command_line_exits_2(argv):
    status, out, err = cli.execute(argv, no_worker, CONFINEMENT, no_worker)
    assert (status, out) == (2, "") and err.startswith("usage:")


def test_the_eleven_functions_answer_as_before():
    """`expected_calls.json` holds what the handlers gave the old front, which passed it on."""
    calls = [
        calculation(f"c{index}", entry["function"], **entry["args"])
        for index, entry in enumerate(EXPECTED)
    ]
    assert {entry["function"] for entry in EXPECTED} == set(TOOLS)
    status, out, _ = call(request(*calls), "--json", call_seconds=600)
    found = json.loads(out)
    assert status == 0
    assert found["counts"] == {"total": len(calls), "answered": len(calls), "failed": 0}
    for entry, reply in zip(EXPECTED, found["results"], strict=True):
        shown = {key: reply[key] for key in SHOWN if key in reply}
        assert shown == {key: entry[key] for key in SHOWN if key in entry}, entry


REFUSED = {
    "unknown key": request(ONE, extra=1),
    "unknown calculation key": request({**ONE, "extra": 1}),
    "unknown argument": request(calculation("a", "simplify", expression="1", extra=1)),
    "duplicate id": request(ONE, ONE),
    "id with a space": request({**ONE, "id": "a b"}),
    "id with a line break": request({**ONE, "id": "a\n"}),
    "id with a colon": request({**ONE, "id": "a:b"}),
    "id of 33 characters": request({**ONE, "id": "a" * 33}),
    "33 calculations": request(*[{**ONE, "id": f"c{n}"} for n in range(33)]),
    "no calculations": request(),
    "over 1 MiB": request(ONE) + b" " * (1024 * 1024 + 1 - len(request(ONE))),
    "invalid JSON": b"{",
    "not UTF-8": b"\xff\xfe{}",
    "repeated key": b'{"schema": "cas-request/1", "schema": "cas-request/1"}',
    "deep nesting": b"[" * 100_000,
    "NaN": b'{"schema": NaN, "calculations": []}',
    "a list": b"[]",
    "other schema": request(ONE).replace(b"cas-request/1", b"cas-request/2"),
    "the internal build": request(calculation("a", "build", expression="1")),
    "an unknown function": request(calculation("a", "eval", expression="1")),
    "a name ending in a line break": request(
        calculation("a", "differentiate", expression="x", variable="x\n")
    ),
}


@pytest.mark.parametrize("name", REFUSED)
def test_a_bad_request_exits_2_and_starts_no_worker(name):
    status, out, err = call(REFUSED[name], make_pool=no_worker)
    assert (status, out) == (2, ""), name
    assert err.startswith("parse: ") and len(err) <= 301


def test_exactly_1_mib_is_read():
    data = request(ONE)
    status, out, _ = call(data + b" " * (1024 * 1024 - len(data)))
    assert status == 0 and "a: 2\n" in out


def test_a_broker_variable_is_refused(monkeypatch):
    monkeypatch.setenv("IMPERIUM_CAS_BROKER", "x")
    status, out, _ = call(request(ONE), make_pool=no_worker)
    assert (status, out) == (2, "")


def limit_pools(scripts: dict):
    """Each id in `scripts` runs a test worker under its own limits; others are real."""
    real = pools()

    def make(calculation: dict) -> Pool:
        if calculation["id"] not in scripts:
            return real(calculation)
        script, limits = scripts[calculation["id"]]
        return Pool(make_spawner(script), Limits(**limits), spare=False)

    return make


def test_each_limit_is_reported_and_the_others_answer():
    scripts = {
        "cpu": ("spin.py", {"cpu_seconds": 2, "wall_seconds": 90}),
        "mem": ("alloc.py", {"memory_mib": 256, "wall_seconds": 90}),
        "time": ("sleep.py", {"wall_seconds": 5}),
    }
    calls = [ONE, *[{**ONE, "id": name} for name in scripts], {**ONE, "id": "z"}]
    status, out, _ = call(request(*calls), "--json", make_pool=limit_pools(scripts))
    found = results(out)
    assert status == 10
    assert {name: found[name].get("limit") for name in scripts} == {
        "cpu": "cpu",
        "mem": "memory",
        "time": "wall clock",
    }, out
    assert all(found[name]["category"] == "limit" for name in scripts)
    assert found["a"]["text"] == found["z"]["text"] == "2"
    assert json.loads(out)["counts"] == {"total": 5, "answered": 2, "failed": 3}


def test_the_end_of_the_call_gives_each_result_one_reason():
    scripts = {
        "own": ("sleep.py", {"wall_seconds": 4}),
        "cut_short": ("sleep.py", {"wall_seconds": 90}),
        "never": ("sleep.py", {"wall_seconds": 90}),
    }
    calls = [{**ONE, "id": name} for name in scripts]
    status, out, _ = call(
        request(*calls), "--json", make_pool=limit_pools(scripts), call_seconds=8, workers=1
    )
    assert status == 10
    assert [entry["category"] for entry in json.loads(out)["results"]] == [
        "limit",
        "call_ended",
        "not_run",
    ], out


class Recording:
    """A spawner that keeps every worker and how many were alive when each started."""

    def __init__(self, spawner):
        self.spawner = spawner
        self.lock = threading.Lock()
        self.started: list = []
        self.most_alive = 0

    def spawn(self, limits):
        with self.lock:
            proc = self.spawner.spawn(limits)
            self.started.append(proc)
            alive = sum(worker.poll() is None for worker in self.started)
            self.most_alive = max(self.most_alive, alive)
        return proc

    def __getattr__(self, name):
        return getattr(self.spawner, name)


def test_one_worker_each_at_most_four_at_once_and_none_left():
    spawner = Recording(isolated_spawner())
    calls = [{**ONE, "id": f"c{n}"} for n in range(12)]
    status, out, _ = call(
        request(*calls), make_pool=runner.single_use_pools(spawner, Limits(wall_seconds=60))
    )
    assert status == 0, out
    assert len(spawner.started) == 12
    assert len({worker.pid for worker in spawner.started}) == 12
    assert spawner.most_alive <= min(4, os.cpu_count())
    assert all(worker.poll() is not None for worker in spawner.started)


def test_the_call_ends_in_time_and_leaves_no_worker():
    assert runner.CALL_SECONDS == 100 and runner.WORKERS == 4
    spawner = Recording(make_spawner("sleep.py"))
    calls = [{**ONE, "id": f"c{n}"} for n in range(12)]
    started = time.monotonic()
    status, out, _ = call(
        request(*calls),
        "--json",
        make_pool=runner.single_use_pools(spawner, Limits(wall_seconds=90)),
        call_seconds=6,
    )
    assert time.monotonic() - started <= 6 + 2
    assert status == 10
    assert {entry["category"] for entry in results(out).values()} == {"call_ended", "not_run"}
    assert all(worker.poll() is not None for worker in spawner.started)


@pytest.mark.parametrize(
    ("spelled", "signed"),
    [(f"{name}(x + 1, 2y)", f"x + 1 {sign} 2y") for name, sign in SPELLED_SIGNS],
)
def test_a_spelled_relation_is_the_same_tree(spelled, signed):
    assert dump(parse(spelled)) == dump(parse(signed))


@pytest.mark.parametrize(
    "text",
    [
        "Lt(x, 1) + 1",
        "(Lt(x, 1))",
        "sin(Eq(x, 1))",
        "[Ne(x, 1)]",
        "x + Le(x, 1)",
        "Gt(x, 1) = 1",
        "Ge(Le(x, 1), 2)",
        "Eq(x < 1, 2)",
        "Lt(x)",
        "Eq(1)",
        "Lt(x, 1, 2)",
    ],
)
def test_a_spelled_relation_inside_another_expression_is_refused(text):
    with pytest.raises(ParseError):
        parse(text)


UNANSWERED = [
    calculation("u", "integrate", expression="exp(x^x)", variable="x"),
    calculation("s", "solve", equations=["exp(x) + x = 0"], domain="real"),
    calculation("e", "equal", left="atan(1/2) + atan(1/3)", right="pi/4"),
]


def test_an_answer_that_is_none_says_so_first():
    status, out, _ = call(request(*UNANSWERED))
    lines = out.splitlines()
    assert status == 0, out
    assert lines[0].startswith("u: UNEVALUATED (no antiderivative found) Integral(")
    assert lines[1].startswith("s: UNEVALUATED (not solved) ConditionSet(")
    assert lines[2] == "e: UNKNOWN (agrees at 10 random points, not proved)"
    status, out, _ = call(request(*UNANSWERED), "--json")
    found = results(out)
    assert found["u"]["kind"] == found["s"]["kind"] == "unevaluated"
    assert found["s"]["note"] == "not solved"
    assert found["e"]["text"] == "unknown" and found["e"]["note"].endswith("not proved")


def test_every_complete_output_counts_total_and_failed():
    status, out, _ = call(request(ONE))
    assert (status, out.splitlines()[-1]) == (0, "complete: 1 of 1, 0 failed")
    status, out, _ = call(request(ONE, calculation("b", "simplify", expression="1 +")))
    assert (status, out.splitlines()[-1]) == (10, "complete: 2 of 2, 1 failed")
    assert out.splitlines()[1].startswith("b: parse: ")
    assert [line for line in out.splitlines() if "complete" in line] == [out.splitlines()[-1]]
    status, out, _ = call(request(ONE), "--latex")
    assert "a: 2; LaTeX: 2\n" in out


def front(*argv: str, data: bytes = b""):
    return subprocess.run(  # noqa: S603 - a fixed interpreter and script
        [sys.executable, "-I", "-B", str(HERE / "run_front.py"), *argv],
        input=data,
        capture_output=True,
        timeout=WORKER_TIMEOUT,
        check=False,
    )


def test_the_command_reads_standard_input_and_prints_the_answer():
    done = front("run", "--json", data=request(ONE))
    assert done.returncode == 0, done.stderr
    assert results(done.stdout.decode())["a"]["text"] == "2"
    done = front("run", data=b"{")
    assert (done.returncode, done.stdout) == (2, b"")


def test_an_error_in_the_front_exits_1_without_counts():
    for flags in ((), ("--json",)):
        done = front("--break", "run", *flags, data=request(ONE))
        assert done.returncode == 1, done.stderr
        assert done.stdout == b""


def reply(text: str) -> dict:
    return {"ok": True, "text": text, "latex": text, "kind": "expression"}


@pytest.mark.parametrize("as_json", [False, True])
def test_the_output_is_never_over_24_kib_and_nothing_shown_is_shortened(as_json):
    calls = [{**ONE, "id": f"c{n:02d}"} for n in range(32)]
    texts = [str(n % 10) * (100 if n % 3 else 5_000) for n in range(31)] + ["7" * 60_000]
    out, failed = output.render(
        calls,
        [reply(text) for text in texts],
        {"landlock": "landlock"},
        as_json=as_json,
        latex=True,
    )
    assert len(out.encode()) <= output.TOTAL_CAP
    assert 0 < failed < 32
    if not as_json:
        assert out.splitlines()[-1] == f"complete: 32 of 32, {failed} failed"
        assert "c31: cut: the result is" in out and "over the output cap by itself" in out
        return
    found = json.loads(out)
    assert found["counts"] == {"total": 32, "answered": 32 - failed, "failed": failed}
    for entry, text in zip(found["results"], texts, strict=True):
        if entry["ok"]:
            assert entry["text"] == text == entry["latex"]
        else:
            assert entry["category"] == "cut" and entry["size"] > len(text)


def test_one_result_too_large_by_itself_is_cut():
    out, failed = output.render([ONE], [reply("7" * 20_000)], {}, as_json=False, latex=True)
    assert failed == 1 and out.startswith("a: cut: ") and "1 of 1, 1 failed" in out


def test_a_control_character_does_not_start_a_new_line():
    out, _ = output.render(
        [ONE],
        [{"ok": False, "category": "math", "message": "math: a\rb\u2028c\x1b[2J"}],
        {},
        as_json=False,
        latex=False,
    )
    assert out == "a: math: a b c [2J\ncomplete: 1 of 1, 1 failed\n"


@pytest.mark.parametrize("broker, expected", [(True, 2), (False, 4)])
def test_under_a_broker_no_more_than_two_workers_run_at_once(monkeypatch, broker, expected):
    monkeypatch.setattr(runner.os, "cpu_count", lambda: 8)
    if broker:
        monkeypatch.setenv("IMPERIUM_CAS_BROKER", "1,2")
    else:
        monkeypatch.delenv("IMPERIUM_CAS_BROKER", raising=False)
    assert runner.worker_count() == expected


def test_a_front_started_from_a_virtual_environment_calculates(tmp_path):
    """A caller may start the package with a venv's `python`. On Windows that is a redirector
    which starts a second process, and a worker's job allows one."""
    folder = tmp_path / "venv"
    venv.create(folder, symlinks=os.name != "nt")
    if sys.platform == "win32":
        python, site = folder / "Scripts" / "python.exe", folder / "Lib" / "site-packages"
    else:
        version = f"python{sys.version_info.major}.{sys.version_info.minor}"
        python, site = folder / "bin" / "python", folder / "lib" / version / "site-packages"
    source = Path(cli.__file__).resolve().parents[1]
    (site / "paths.pth").write_text(
        f"{source}\n{sysconfig.get_paths()['purelib']}\n", encoding="utf-8"
    )
    request = {
        "schema": "cas-request/1",
        "calculations": [{"id": "a", "function": "simplify", "args": {"expression": "x+x"}}],
    }
    done = subprocess.run(  # noqa: S603 - the venv made above
        [str(python), "-I", "-B", "-m", "imperium_cas", "run", "--json"],
        input=json.dumps(request).encode(),
        capture_output=True,
        timeout=WORKER_TIMEOUT,
    )
    assert json.loads(done.stdout)["results"][0]["ok"], done.stdout
    assert done.returncode == 0
