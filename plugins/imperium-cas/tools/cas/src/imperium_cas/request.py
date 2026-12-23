"""Reads one `cas-request/1` request (front side, no SymPy).

Anything wrong with the request refuses the whole of it, so nothing is calculated and no worker
starts: bytes over 1 MiB, anything but one JSON object in UTF-8 without repeated keys, an unknown
key, a bad or repeated `id`, more than 32 calculations, a function outside the eleven, or
arguments that break the function's schema. A message never repeats the request's text.
"""

import json
import re

from .checker import problem
from .schemas import FUNCTION_SCHEMAS

SCHEMA = "cas-request/1"
MAX_BYTES = 1024 * 1024
MAX_CALCULATIONS = 32
ERROR_CHARS = 300  # a message is cut to this
ID = re.compile(r"[A-Za-z0-9_-]{1,32}")


class RequestError(Exception):
    """Why the request is refused, as `parse: ...`."""

    def __init__(self, message: str):
        super().__init__(f"parse: {message}"[:ERROR_CHARS])


def unique(pairs: list) -> dict:
    found = dict(pairs)
    if len(found) != len(pairs):
        raise RequestError("the request repeats a key")
    return found


def no_constant(name: str):
    raise RequestError("the request has a number that JSON does not allow")


def load(data: bytes):
    if len(data) > MAX_BYTES:
        raise RequestError("the request is over 1 MiB")
    try:
        text = data.decode("utf-8-sig")
    except UnicodeDecodeError as exc:
        raise RequestError(f"the request is not UTF-8 (byte {exc.start})") from None
    try:
        return json.loads(text, object_pairs_hook=unique, parse_constant=no_constant)
    except json.JSONDecodeError as exc:
        where = f"line {exc.lineno} column {exc.colno}"
        raise RequestError(f"the request is not valid JSON ({where})") from None
    except (ValueError, RecursionError):
        raise RequestError("the request has a number or a nesting that is too large") from None


def parse_request(data: bytes) -> list[dict]:
    """The calculations `[{"id", "function", "args"}]`, or raise `RequestError`."""
    request = load(data)
    if not isinstance(request, dict) or set(request) != {"schema", "calculations"}:
        raise RequestError("the request is an object with exactly 'schema' and 'calculations'")
    if request["schema"] != SCHEMA:
        raise RequestError(f"'schema' must be '{SCHEMA}'")
    calculations = request["calculations"]
    if not isinstance(calculations, list) or not 1 <= len(calculations) <= MAX_CALCULATIONS:
        raise RequestError(f"'calculations' is a list of 1 to {MAX_CALCULATIONS}")
    seen: set[str] = set()
    for index, item in enumerate(calculations):
        check_calculation(index, item, seen)
    return calculations


def check_calculation(index: int, item, seen: set[str]) -> None:
    where = f"calculation {index + 1}"
    if not isinstance(item, dict) or set(item) != {"id", "function", "args"}:
        raise RequestError(f"{where}: exactly 'id', 'function' and 'args' are needed")
    name = item["id"]
    if not isinstance(name, str) or ID.fullmatch(name) is None:
        raise RequestError(f"{where}: 'id' is 1 to 32 of letters, digits, _ and -")
    if name in seen:
        raise RequestError(f"{where}: 'id' is used twice")
    seen.add(name)
    function = item["function"]
    if not isinstance(function, str) or function not in FUNCTION_SCHEMAS:
        raise RequestError(f"{where}: the functions are {', '.join(FUNCTION_SCHEMAS)}")
    found = problem(FUNCTION_SCHEMAS[function]["input_schema"], item["args"])
    if found is not None:
        raise RequestError(f"{where}: {found}")
