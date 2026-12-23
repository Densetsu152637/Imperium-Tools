"""The hostile corpus through the eleven functions, in limited workers.

Each line is the main argument of one function, in turn (`support.tool_requests`), and goes
through the command (`cli.execute`), so it runs in a fresh worker under CPU, memory and wall
limits. A reply is
a result or a `parse`, `guard`, `math` or `limit` error, never `refused` (the audit hook saw an
event outside the allow-list) or `crashed`. A line from a section that the parser and the guard
must refuse gets `parse` or `guard` only, so a function that skips the guard fails here: it
gives a result, or SymPy's `math` or `limit` error.
"""

import json
import sys
import time

import pytest

from imperium_cas.cli import execute
from imperium_cas.pool import Limits, Pool
from imperium_cas.request import MAX_CALCULATIONS, SCHEMA
from imperium_cas.tools import TOOLS
from support import CONFINEMENT, MEASUREMENTS, make_spawner, tool_requests
from test_hostile import ENTRIES

CHUNKS = 8  # each chunk well inside the per-test watchdog
# Pools per chunk, so it runs in parallel (two on Windows, where the test run shares one
# Job Object with a memory cap).
PARALLEL = 2 if sys.platform == "win32" else 4
ACCEPTED = frozenset({"parse", "guard", "math", "limit"})
REFUSING = frozenset({"parse", "guard"})
# The sections that test_hostile.py shows are refused by `check(parse(text))` alone.
REFUSED_SECTIONS = ("Python code", "string, f-string", "Guard bypasses")


def fault(section: str, reply: dict) -> str | None:
    """What is wrong with the reply to a line of `section`, or `None`."""
    must_refuse = section.startswith(REFUSED_SECTIONS)
    if reply.get("ok") is True:
        return "a result for a line that must be refused" if must_refuse else None
    category = reply.get("category")
    if category in (REFUSING if must_refuse else ACCEPTED):
        return None
    return f"error category {category!r}: {str(reply.get('message'))[:120]}"


def corpus_calls() -> list[tuple[str, str, dict]]:
    """`(section, function, arguments)` for each line, the functions in turn."""
    calls = []
    for index, (section, line) in enumerate(ENTRIES):
        requests = tool_requests(line)
        calls.append((section, *requests[index % len(requests)]))
    return calls


@pytest.mark.parametrize("chunk", range(CHUNKS))
def test_the_hostile_corpus_through_the_functions(chunk):
    calls = corpus_calls()[chunk::CHUNKS]
    limits = Limits(cpu_seconds=3, memory_mib=512, wall_seconds=30)
    replies: dict[str, dict] = {}

    class Kept(Pool):
        """The reply as the worker gave it, before the output cap."""

        def __init__(self, name: str):
            super().__init__(make_spawner(), limits, spare=False)
            self.name = name

        def call(self, *args, **kwargs) -> dict:
            replies[self.name] = super().call(*args, **kwargs)
            return replies[self.name]

    started = time.monotonic()
    faults = []
    for first in range(0, len(calls), MAX_CALCULATIONS):
        batch = calls[first : first + MAX_CALCULATIONS]
        calculations = [
            {"id": f"c{first + index}", "function": name, "args": args}
            for index, (_, name, args) in enumerate(batch)
        ]
        data = json.dumps({"schema": SCHEMA, "calculations": calculations}).encode()
        status, out, err = execute(
            ["run", "--json"],
            lambda data=data: data,
            CONFINEMENT,
            lambda calculation: Kept(calculation["id"]),
            call_seconds=270,
            workers=PARALLEL,
        )
        assert status in (0, 10), err
        assert json.loads(out)["counts"]["total"] == len(batch)
        for calculation, (section, name, args) in zip(calculations, batch, strict=True):
            problem = fault(section, replies[calculation["id"]])
            if problem:
                faults.append(f"{name} {str(args)[:80]}: {problem}")
    MEASUREMENTS.append(
        f"corpus chunk {chunk} through the command ({sys.platform}): {len(calls)} calls in"
        f" {time.monotonic() - started:.0f} s"
    )
    assert faults == []


def test_every_function_gets_lines_that_must_be_refused():
    """So a skipped guard in any one function meets a line that shows it."""
    reached = {name for section, name, _ in corpus_calls() if section.startswith(REFUSED_SECTIONS)}
    assert reached == set(TOOLS)


@pytest.mark.parametrize(
    "reply",
    [
        {"ok": True, "text": "1"},
        {"ok": False, "category": "math", "message": "math: from SymPy"},
        {"ok": False, "category": "limit", "message": "limit: CPU"},
    ],
)
def test_the_check_catches_a_skipped_guard(reply):
    """What a function without the guard would reply is a fault for a line to be refused."""
    assert fault("Guard bypasses", reply) is not None
    assert fault("another section", reply) is None


@pytest.mark.parametrize(
    "reply",
    [
        {"ok": False, "category": "refused"},
        {"ok": False, "category": "crashed"},
        {"ok": False, "category": "cancelled"},
        {"ok": False},
        {},
    ],
)
def test_the_check_refuses_every_other_reply(reply):
    assert fault("Guard bypasses", reply) is not None
    assert fault("another section", reply) is not None


@pytest.mark.parametrize("category", sorted(REFUSING))
def test_the_check_accepts_a_refusal(category):
    for section in (*REFUSED_SECTIONS, "another section"):
        assert fault(section, {"ok": False, "category": category}) is None
