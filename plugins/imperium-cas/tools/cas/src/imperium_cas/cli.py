"""The command: `run [--json] [--latex]` on one request from standard input, or
`functions [--json]` (front side, no SymPy).

Exit statuses: 0 every calculation answered; 10 complete output with at least one failed; 2 a bad
command line or request, nothing calculated. An unhandled error ends Python with 1, and the
output is written only once it is complete.
"""

import sys

from .output import dump, render
from .request import MAX_BYTES, RequestError, parse_request
from .runner import BROKER, broker_is_set, run_batch, single_use_pools, standalone_spawner
from .schemas import FUNCTION_SCHEMAS

ANSWERED = 0
BAD_REQUEST = 2
SOME_FAILED = 10
USAGE = "usage: python -m imperium_cas run [--json] [--latex] < request.json | functions [--json]"
OPTIONS = {"run": ("--json", "--latex"), "functions": ("--json",)}


def arguments(argv: list[str]) -> tuple[str, set[str]] | None:
    if not argv or argv[0] not in OPTIONS:
        return None
    flags = argv[1:]
    if len(set(flags)) != len(flags) or not set(flags) <= set(OPTIONS[argv[0]]):
        return None
    return argv[0], set(flags)


def listing(as_json: bool) -> str:
    if as_json:
        found = [{"name": name, **entry} for name, entry in FUNCTION_SCHEMAS.items()]
        return dump({"schema": "cas-functions/1", "functions": found}) + "\n"
    lines = []
    for name, entry in FUNCTION_SCHEMAS.items():
        schema = entry["input_schema"]
        required = schema["required"]
        optional = [key for key in schema["properties"] if key not in required]
        lines.append(
            f"{name}({', '.join(required)}) [{', '.join(optional)}]: {entry['description']}"
        )
    return "\n".join(lines) + "\n"


def execute(
    argv: list[str], read, confinement: str, make_pool=None, **batch
) -> tuple[int, str, str]:
    """`(status, stdout, stderr)`. `read()` gives the request's bytes; `make_pool` and `batch`
    (`call_seconds`, `workers`) replace the production workers and limits in tests."""
    parsed = arguments(argv)
    if parsed is None:
        return BAD_REQUEST, "", USAGE + "\n"
    command, flags = parsed
    if command == "functions":
        return ANSWERED, listing("--json" in flags), ""
    if broker_is_set():
        return BAD_REQUEST, "", f"{BROKER} is set, and this command does not use a broker\n"
    try:
        calculations = parse_request(read())
    except RequestError as exc:
        return BAD_REQUEST, "", f"{exc}\n"
    pools = make_pool or single_use_pools(standalone_spawner())
    replies = run_batch(calculations, pools, **batch)
    out, failed = render(
        calculations,
        replies,
        {"landlock": confinement, "workers": "one for each calculation"},
        as_json="--json" in flags,
        latex="--latex" in flags,
    )
    return SOME_FAILED if failed else ANSWERED, out, ""


def main(argv: list[str], confinement: str) -> int:
    status, out, err = execute(argv, lambda: sys.stdin.buffer.read(MAX_BYTES + 1), confinement)
    sys.stderr.write(err)
    sys.stdout.buffer.write(out.encode("utf-8", "backslashreplace"))
    sys.stdout.buffer.flush()
    return status
