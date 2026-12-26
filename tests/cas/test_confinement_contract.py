"""Portable CAS CLI and worker-boundary checks using in-memory processes."""

import errno
from io import BytesIO
from threading import Event
from types import SimpleNamespace
from unittest.mock import Mock

import pytest

from imperium_cas import cli, landlock, lockdown, runner
from imperium_cas.framing import REPLY_CAP, encode_frame
from imperium_cas.pool import REQUIRED, Limits, Pool, PosixSpawner, Spawner, WorkerProcess

# The request example in the CAS README, followed by a second calculation for the mixed case.
REQUEST = (
    b'{"schema":"cas-request/1","calculations":[{"id":"a","function":"solve",'
    b'"args":{"equations":["x^2 = 4"]}}]}'
)
MIXED_REQUEST = REQUEST[:-2] + b',{"id":"b","function":"simplify","args":{"expression":"1+1"}}]}'
SOLVE_FRAME = b'\x00\x00\x00\x31{"tool":"solve","args":{"equations":["x^2 = 4"]}}'
SIMPLIFY_FRAME = b'\x00\x00\x00\x2f{"tool":"simplify","args":{"expression":"1+1"}}'
SOLVED = {"ok": True, "text": "{-2, 2}", "kind": "set", "domain": "complex"}
LIMITED = {"ok": False, "category": "limit", "message": "limit: CPU time (1 s)", "limit": "cpu"}
SOLVED_RESULT = b'{"id":"a","ok":true,"text":"{-2, 2}","kind":"set","domain":"complex"}'
LIMITED_RESULT = (
    b'{"id":"b","ok":false,"category":"limit","message":"limit: CPU time (1 s)","limit":"cpu"}'
)
PROTECTIONS = (
    b'"protections":{"landlock":"landlock","workers":"one for each calculation",'
    b'"locks":["test-box"],"outer":"none"}'
)
SUCCESS = (
    b'{"schema":"cas-result/1","counts":{"total":1,"answered":1,"failed":0},'
    + PROTECTIONS
    + b',"results":['
    + SOLVED_RESULT
    + b"]}\n"
)
MIXED = (
    b'{"schema":"cas-result/1","counts":{"total":2,"answered":1,"failed":1},'
    + PROTECTIONS
    + b',"results":['
    + SOLVED_RESULT
    + b","
    + LIMITED_RESULT
    + b"]}\n"
)
USAGE = (
    b"usage: python -m imperium_cas run [--json] [--latex] [--outer NAME] < request.json"
    b" | status [--json] [--outer NAME] | functions [--json]\n"
)
FUNCTION_LINES = (
    "simplify(expression) [assume]: Simplify an expression exactly.",
    "expand(expression) [assume]: Expand products and powers.",
    "factor(expression) [gaussian, assume]: Factor a polynomial, or an integer into primes.",
    "solve(equations) [variables, domain, assume]: Solve equations (a = b, or an expression = 0)"
    " or one inequality; states the domain.",
    "differentiate(expression) [variable, order, assume]: Differentiate.",
    "integrate(expression) [variable, lower, upper, assume]:"
    " Antiderivative (no + C), or the definite integral with lower and upper.",
    "limit(expression, to) [variable, direction, assume]:"
    " Limit as variable goes to `to` (oo allowed).",
    "series(expression) [variable, at, order, assume]: Taylor or Laurent series with its O() term.",
    "matrix(matrix, operation) [rhs, assume]: A matrix operation.",
    "evaluate(expression) [digits, at, assume]: Decimal value to `digits` significant digits,"
    " with `at` values substituted.",
    "equal(left, right) [assume]: Whether two expressions are equal: true (proved),"
    " false (with a point), or unknown.",
)
FUNCTION_LIST = "".join(
    f"{line} Syntax: x^2, 2x, sqrt(x), pi, E, I, oo.\n" for line in FUNCTION_LINES
).encode("utf-8")


def ready_frame(locks: dict[str, bool]) -> bytes:
    """Report fixed capabilities, without invoking an operating-system lock."""
    ready = {
        "ready": True,
        "audit_hook": True,
        "pid": 17,
        "applied": {"address_space": 1 << 30},
        "locks": locks,
    }
    return encode_frame(ready, REPLY_CAP)


def worker_process(locks: dict[str, bool], reply: dict[str, object]) -> Mock:
    """Provide a worker's two frames and retain an observable stdin after it closes."""
    proc = Mock(spec=WorkerProcess)
    proc.pid = 17
    proc.stdin = Mock(spec=BytesIO)
    proc.stdout = BytesIO(ready_frame(locks) + encode_frame(reply, REPLY_CAP))
    proc.poll.return_value = proc.wait.return_value = 0
    return proc


def memory_spawner(required: frozenset[str]) -> Mock:
    """Implement the confinement interface with no native process or usage poll."""
    spawner = Mock(spec=Spawner)
    spawner.required = required
    spawner.poller.return_value = None
    spawner.exceeded.return_value = None
    return spawner


@pytest.fixture(autouse=True)
def inert_cli(monkeypatch: pytest.MonkeyPatch) -> None:
    """Keep the real CLI byte writer and batch runner over inert dependencies."""
    monkeypatch.delenv(runner.BROKER, raising=False)
    monkeypatch.setattr(cli, "SYSTEM", "linux")
    monkeypatch.setattr(cli, "watch", Mock())
    monkeypatch.setattr(runner, "worker_count", lambda: 1)


@pytest.fixture(params=["posix", "alternate"])
def backend(request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> Mock:
    """Use a POSIX adapter with stubbed I/O, or a structural confinement double."""
    required = frozenset({"test-box"})
    spawner = memory_spawner(required)
    if request.param == "posix":
        posix = PosixSpawner(required=required, unlimited_on_windows=True)
        monkeypatch.setattr(posix, "spawn", spawner.spawn)
        monkeypatch.setattr(posix, "poller", spawner.poller)
        monkeypatch.setattr(cli, "standalone_spawner", Mock(return_value=posix))
    else:
        monkeypatch.setattr(cli, "standalone_spawner", Mock(return_value=spawner))
    return spawner.spawn


@pytest.mark.parametrize(
    ("argv", "expected"),
    [
        pytest.param(["wrong"], (2, b"", USAGE), id="usage"),
        pytest.param(["functions"], (0, FUNCTION_LIST, b""), id="functions"),
    ],
)
def test_cli_commands_keep_their_bytes_without_worker_input(
    argv: list[str],
    expected: tuple[int, bytes, bytes],
    backend: Mock,
    capsysbinary: pytest.CaptureFixture[bytes],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Usage and discovery keep their bytes without reading or spawning."""
    read = Mock()
    monkeypatch.setattr(cli, "read_input", read)
    status = cli.main(argv, "landlock")
    assert (status, *capsysbinary.readouterr()) == expected
    read.assert_not_called()
    backend.assert_not_called()


def test_cli_rejects_a_bad_request_before_worker_start(
    backend: Mock,
    capsysbinary: pytest.CaptureFixture[bytes],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """The same bad wire schema gives exit 2 under both confinement backends."""
    read = Mock(return_value=REQUEST.replace(b"cas-request/1", b"cas-request/2"))
    monkeypatch.setattr(cli, "read_input", read)
    assert cli.main(["run", "--json"], "landlock") == 2
    assert capsysbinary.readouterr() == (b"", b"parse: 'schema' must be 'cas-request/1'\n")
    read.assert_called_once_with()
    backend.assert_not_called()


@pytest.mark.parametrize("mixed", [False, True], ids=["complete", "mixed"])
def test_cli_keeps_request_frames_and_result_bytes(
    mixed: bool,
    backend: Mock,
    capsysbinary: pytest.CaptureFixture[bytes],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Identical input reaches either backend with identical framing and output."""
    replies = (SOLVED, LIMITED) if mixed else (SOLVED,)
    workers = [worker_process({"test-box": True}, reply) for reply in replies]
    backend.side_effect = workers
    read = Mock(return_value=MIXED_REQUEST if mixed else REQUEST)
    monkeypatch.setattr(cli, "read_input", read)
    assert cli.main(["run", "--json"], "landlock") == (10 if mixed else 0)
    assert capsysbinary.readouterr() == (MIXED if mixed else SUCCESS, b"")
    read.assert_called_once_with()
    assert backend.call_count == len(workers)
    frames = (SOLVE_FRAME, SIMPLIFY_FRAME) if mixed else (SOLVE_FRAME,)
    for worker, frame in zip(workers, frames, strict=True):
        worker.stdin.write.assert_called_once_with(frame)


def test_cli_keeps_missing_protection_bytes(
    backend: Mock,
    capsysbinary: pytest.CaptureFixture[bytes],
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """Both adapters refuse a missing requirement before sending a request frame."""
    proc = worker_process({"test-box": False}, SOLVED)
    backend.return_value = proc
    read = Mock(return_value=REQUEST)
    monkeypatch.setattr(cli, "read_input", read)
    assert cli.main(["run", "--json"], "landlock") == 4
    assert capsysbinary.readouterr() == (
        b"",
        b"unprotected: missing test-box; nothing was calculated\n",
    )
    read.assert_called_once_with()
    backend.assert_called_once()
    proc.stdin.write.assert_not_called()


def test_absent_front_landlock_stops_before_any_input(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    """An unavailable ABI prevents a Linux calculation before front or worker I/O."""
    read, spawner, apply = Mock(), Mock(), Mock()
    monkeypatch.setattr(landlock, "sys", SimpleNamespace(platform="linux"))
    monkeypatch.setattr(landlock, "STATE", {"confinement": None})
    monkeypatch.setattr(landlock, "abi", Mock(side_effect=OSError(errno.ENOSYS, "unavailable")))
    monkeypatch.setattr(landlock, "apply", apply)
    monkeypatch.setattr(landlock, "exec_roots", Mock())
    monkeypatch.setattr(cli, "standalone_spawner", spawner)

    result = cli.execute(["run"], read, landlock.confine())

    assert result == (4, "", "unprotected: missing front landlock; nothing was calculated\n")
    read.assert_not_called()
    spawner.assert_not_called()
    apply.assert_not_called()


@pytest.mark.parametrize(
    "missing", [pytest.param(None, id="available"), "landlock", "seccomp", "other-processor"]
)
def test_linux_worker_needs_both_protections_before_input(
    missing: str | None, monkeypatch: pytest.MonkeyPatch
) -> None:
    """Only a Linux worker reporting both protections receives a request frame."""
    locks = dict.fromkeys(REQUIRED["linux"], True)
    name = "seccomp" if missing == "other-processor" else missing
    if missing == "other-processor":
        library = Mock(side_effect=AssertionError("attempted to load a native library"))
        monkeypatch.setattr(lockdown, "ctypes", SimpleNamespace(CDLL=library))
        monkeypatch.setattr(lockdown, "machine", lambda: "riscv64")
        locks[name] = lockdown.seccomp()
        library.assert_not_called()
    elif name is not None:
        locks[name] = False

    proc = worker_process(locks, SOLVED)
    spawner = memory_spawner(REQUIRED["linux"])
    spawner.spawn.return_value = proc
    read = Mock(return_value=REQUEST)

    result = cli.execute(["run"], read, "landlock", runner.single_use_pools(spawner))

    read.assert_called_once_with()
    spawner.spawn.assert_called_once()
    if name is None:
        assert result == (0, "a: {-2, 2} (complex)\ncomplete: 1 of 1, 0 failed\n", "")
        spawner.arm.assert_called_once_with(proc)
        proc.stdin.write.assert_called_once_with(SOLVE_FRAME)
    else:
        assert result == (4, "", f"unprotected: missing {name}; nothing was calculated\n")
        spawner.arm.assert_not_called()
        proc.stdin.write.assert_not_called()


class ReadyWithoutReply(BytesIO):
    """Yield the ready frame, then wait briefly for the synthetic worker to stop."""

    def __init__(self, ready: bytes, stopped: Event) -> None:
        super().__init__(ready)
        self.stopped = stopped

    def read(self, size: int = -1) -> bytes:
        data = super().read(size)
        if data:
            return data
        assert self.stopped.wait(5), "the parent did not stop the simulated worker"
        return b""


def test_parent_cpu_poll_stops_a_worker_that_does_not_reply() -> None:
    """A sample at the CPU boundary passes, then the next sample stops the worker."""
    stopped = Event()
    proc = Mock(spec=WorkerProcess)
    proc.pid = 17
    proc.stdin = Mock(spec=BytesIO)
    locks = dict.fromkeys(REQUIRED["darwin"], True)
    proc.stdout = ReadyWithoutReply(ready_frame(locks), stopped)
    proc.kill.side_effect = stopped.set
    proc.poll.side_effect = lambda: 70 if stopped.is_set() else None
    proc.wait.return_value = 70
    spawner = memory_spawner(REQUIRED["darwin"])
    spawner.spawn.return_value = proc
    # Start at 10 s. With a 1 s allowance and 1 s grace, 12 s is still in bounds.
    usage = Mock(side_effect=[(1024, 10.0), (1024, 12.0), (1024, 12.25)])
    pool = Pool(spawner, Limits(cpu_seconds=1, wall_seconds=3), usage=usage, spare=False)
    try:
        reply = pool.call({"tool": "simplify", "args": {"expression": "1+1"}})
    finally:
        pool.close()

    assert (reply["category"], reply["limit"]) == ("limit", "cpu")
    assert usage.call_count == 3
    proc.stdin.write.assert_called_once_with(SIMPLIFY_FRAME)
    proc.kill.assert_called_once_with()
    assert proc.stdout.closed and pool.running is None
    spawner.release.assert_called_once_with(proc)
