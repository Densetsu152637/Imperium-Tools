"""The operating system's lock, seen from inside a worker that has no other protection.

`workers/lock_probe.py` has no parser and no audit hook, so every refusal here is the lock's.
Each case runs in its own worker, because the Linux filter ends the process for most of them.
The same actions succeed in a worker without the step, which shows that the action itself works.
"""

import os
import signal
import socket
import subprocess
import sys
import time
import venv
from pathlib import Path

import pytest

from imperium_cas import cli, runner
from imperium_cas.broker import BrokerClient
from imperium_cas.framing import (
    CPU,
    MEMORY,
    REFUSED,
    REPLY_CAP,
    REQUEST_CAP,
    encode_frame,
    read_frame,
)
from imperium_cas.pool import REQUIRED, Limits, Pool, PosixSpawner
from support import (
    BASE_PYTHON,
    CONFINEMENT,
    MEASUREMENTS,
    SRC,
    TESTS,
    WORKER_TIMEOUT,
    isolated_command,
    isolated_spawner,
    make_spawner,
    worker_env,
)

HERE = Path(__file__).resolve().parent
LINUX = sys.platform.startswith("linux")
MAC = sys.platform == "darwin"
WINDOWS = sys.platform == "win32"
SYSTEM = "linux" if LINUX else sys.platform
SIGSYS = 31
# The steps to leave out so that a worker has no lock at all.
NO_LOCK = {"linux": ["landlock", "seccomp"], "darwin": ["seatbelt"], "win32": ["low_integrity"]}
FILE_ACTIONS = {
    "linux": [
        "open_read",
        "open_write",
        "create",
        "truncate",
        "link",
        "symlink",
        "chmod",
        "chown",
        "utime",
        "mkdir",
        "rmdir",
        "rename",
        "delete",
    ],
    "win32": ["open_write", "chmod", "rename", "delete"],
}
FILE_ACTIONS["darwin"] = FILE_ACTIONS["linux"]
# What Landlock alone refuses (it does not cover chmod, chown or times).
LANDLOCK_ACTIONS = ["open_read", "open_write", "create", "mkdir", "rmdir", "rename", "delete"]


def options(without) -> list[str]:
    return [part for name in without for part in ("--without", name)]


def assert_macos_socket_ready(ready: dict[str, object], pid: int, *, seatbelt: bool) -> None:
    """Check the socket worker's own readiness, Seatbelt setup and file proof."""
    if ready.get("ready") is not True or ready.get("pid") != pid:
        pytest.fail("macOS socket worker did not confirm its own readiness", pytrace=False)
    locks = ready.get("locks")
    if not isinstance(locks, dict):
        pytest.fail("macOS socket worker did not report protections", pytrace=False)
    if locks.get("seatbelt") is not seatbelt:
        expected = "applied" if seatbelt else "absent"
        pytest.fail(f"macOS socket worker did not report Seatbelt {expected}", pytrace=False)
    if locks.get("probe") is not seatbelt:
        expected = "locked" if seatbelt else "unlocked"
        pytest.fail(f"macOS socket worker did not report the {expected} file proof", pytrace=False)


def ask(
    action: str,
    without=(),
    limits: Limits | None = None,
    *,
    limited: bool = False,
    hook: bool = False,
    **request,
):
    """One action in one fresh probe worker: `(reply or None if it was killed, exit status)`.
    The descriptor, process and file-size limits are left out unless the action reads them or
    `limited` asks for them, so that they cannot be what refuses. `hook` keeps the audit hook.
    The macOS socket cases check that worker's lock report.
    """
    if action != "rlimits" and not limited:
        without = (*without, "rlimits")
    hooked = ["--hook", "on"] if hook else []
    spawner = make_spawner("lock_probe.py", *options(without), *hooked)
    proc = spawner.spawn(limits or Limits())
    try:
        with proc.stdin:
            ready = read_frame(proc.stdout, REPLY_CAP)
            if MAC and action in ("socket", "network"):
                assert_macos_socket_ready(ready, proc.pid, seatbelt="seatbelt" not in without)
            if limited:
                assert ready["locks"]["rlimits"] is True, ready
            spawner.arm(proc)
            proc.stdin.write(encode_frame({"action": action, **request}, REQUEST_CAP))
        rest = proc.stdout.read()
        status = proc.wait(WORKER_TIMEOUT)
    finally:
        proc.kill()
        proc.wait()
        spawner.release(proc)
        proc.stdout.close()
    assert ready["ready"]
    reply = None
    if len(rest) > 4:
        import io

        reply = read_frame(io.BytesIO(rest), REPLY_CAP)
    return reply, status


def files(tmp_path: Path) -> dict:
    """A normal file of the user's and an empty folder."""
    path = tmp_path / "mine.txt"
    path.write_bytes(b"the user's own file")
    (tmp_path / "empty").mkdir(exist_ok=True)
    return {"path": str(path), "empty": str(tmp_path / "empty")}


def assert_denied(action: str, outcome) -> None:
    reply, status = outcome
    assert reply == {"ok": True, "done": False, "denied": True}, (action, reply, status)


def assert_done(action: str, outcome) -> None:
    reply, status = outcome
    assert reply == {"ok": True, "done": True}, (action, reply, status)


@pytest.mark.parametrize("action", FILE_ACTIONS[SYSTEM])
def test_the_lock_refuses_every_change_to_a_file(tmp_path, action):
    target = files(tmp_path)
    assert_denied(action, ask(action, **target))
    assert Path(target["path"]).read_bytes() == b"the user's own file"


@pytest.mark.parametrize("action", FILE_ACTIONS[SYSTEM])
def test_without_the_lock_the_same_action_succeeds(tmp_path, action):
    assert_done(action, ask(action, NO_LOCK[SYSTEM], **files(tmp_path)))


@pytest.mark.skipif(not LINUX, reason="Landlock is Linux")
def test_landlock_alone_refuses_files(tmp_path):
    for index, action in enumerate(LANDLOCK_ACTIONS):
        folder = tmp_path / str(index)
        folder.mkdir()
        assert_denied(action, ask(action, ["seccomp"], **files(folder)))


@pytest.mark.skipif(not LINUX, reason="seccomp is Linux")
def test_the_filter_alone_refuses_files_and_chmod(tmp_path):
    for index, action in enumerate([*LANDLOCK_ACTIONS, "chmod", "chown", "utime"]):
        folder = tmp_path / str(index)
        folder.mkdir()
        assert_denied(action, ask(action, ["landlock"], **files(folder)))


@pytest.fixture
def listener():
    with socket.socket() as server:
        server.bind(("127.0.0.1", 0))
        server.listen(8)
        yield server.getsockname()[1]


@pytest.mark.skipif(not LINUX, reason="the filter ends the process")
@pytest.mark.parametrize("action", ["socket", "connect", "process", "signal_front"])
def test_the_filter_ends_a_worker_that_reaches_out(action, listener):
    reply, status = ask(action, port=listener, pid=os.getpid())
    assert reply is None and status == -SIGSYS, (action, reply, status)


@pytest.mark.skipif(not LINUX, reason="the filter is Linux")
def test_the_filter_allows_only_the_narrowed_descriptor_commands():
    reply, status = ask("descriptor_commands")
    assert reply["passed"] == [1, 2, 3], (reply, status)


@pytest.mark.skipif(not LINUX, reason="the filter is Linux")
def test_without_the_filter_other_descriptor_commands_pass():
    reply, status = ask("descriptor_commands", ["seccomp"])
    assert {1, 2, 3, 4} < set(reply["passed"]), (reply, status)


@pytest.mark.skipif(not MAC, reason="Seatbelt is macOS")
@pytest.mark.parametrize("action", ["connect", "process", "signal_front"])
def test_seatbelt_refuses_to_reach_out(action, listener):
    assert_denied(action, ask(action, port=listener, pid=os.getpid()))


@pytest.mark.skipif(not MAC, reason="Seatbelt is macOS")
def test_bare_socket_creation_succeeds_without_seatbelt() -> None:
    """The same destination-free fixture succeeds in the permission control."""
    assert_done("socket", ask("socket", ("seatbelt",)))


# --- macOS network refusal, layer by layer ---

# `socket` only makes one; the others are what a worker could do with it. `accept` needs a
# listening socket: with `bind` refused, only `listen` without it could give one.
SOCKET_USES = ["connect", "bind", "listen", "udp_send"]
NETWORK_USES = ["socket", *SOCKET_USES]


def refused_by(layer: str, use: str, errors: set[str], outcome) -> None:
    """The call was refused with one of `errors`; the CI summary records where."""
    reply, status = outcome
    assert reply is not None and reply["done"] is False, (layer, use, reply, status)
    assert reply["errno"] in errors, (layer, use, reply, status)
    MEASUREMENTS.append(f"macOS {layer}, {use}: {reply['errno']} at {reply['stage']}")


@pytest.mark.skipif(not MAC, reason="Seatbelt is macOS")
def test_seatbelt_alone_may_let_a_bare_socket_be_made() -> None:
    """Layer: Seatbelt. A platform fact, not a protection: macOS 26 lets `socket()` through
    `deny default`. Either answer passes, so a macOS that starts to refuse it does too; the
    summary records which. What keeps a worker from a socket is the descriptor limit, below."""
    reply, status = ask("network", use="socket")
    assert reply is not None, status
    assert reply["done"] is True or reply["errno"] == "EPERM", (reply, status)
    made = "allowed" if reply["done"] else "refused"
    MEASUREMENTS.append(f"macOS Seatbelt alone, bare socket: {made}")


@pytest.mark.skipif(not MAC, reason="Seatbelt is macOS")
@pytest.mark.parametrize("use", SOCKET_USES)
def test_seatbelt_alone_refuses_every_use_of_a_socket(use, listener):
    """Layer: Seatbelt. No descriptor limit and no audit hook. Refused at the use, or already
    when the socket is made."""
    outcome = ask("network", use=use, port=listener)
    refused_by("Seatbelt alone", use, {"EPERM", "EACCES"}, outcome)


@pytest.mark.skipif(not MAC, reason="the macOS stack")
@pytest.mark.parametrize("use", NETWORK_USES)
def test_descriptor_limit_alone_refuses_every_socket(use, listener):
    """Layer: `RLIMIT_NOFILE` = 0. No Seatbelt and no audit hook."""
    outcome = ask("network", ("seatbelt",), limited=True, use=use, port=listener)
    refused_by("descriptor limit alone", use, {"EMFILE"}, outcome)
    assert outcome[0]["stage"] == "create", outcome


@pytest.mark.skipif(not MAC, reason="the macOS stack")
@pytest.mark.parametrize("use", NETWORK_USES)
def test_the_production_locks_refuse_socket_creation(use, listener):
    """Layers: Seatbelt and the descriptor limit, as production sets them; no audit hook. No use
    gets as far as a socket. Which of the two refuses is not asserted."""
    outcome = ask("network", limited=True, use=use, port=listener)
    refused_by("Seatbelt and descriptor limit", use, {"EPERM", "EMFILE"}, outcome)
    assert outcome[0]["stage"] == "create", outcome


@pytest.mark.skipif(not MAC, reason="the macOS stack")
@pytest.mark.parametrize("use", NETWORK_USES)
def test_full_stack_audit_hook_ends_a_worker_that_makes_a_socket(use, listener):
    """Layer: the audit hook, with Seatbelt and the limits in place. It acts before the system
    is asked, so this proves nothing about either of them."""
    reply, status = ask("network", limited=True, hook=True, use=use, port=listener)
    assert status == REFUSED, (use, reply, status)
    assert reply == {"ok": False, "category": "refused", "event": "socket.__new__"}, reply


@pytest.mark.parametrize("use", NETWORK_USES)
def test_without_the_lock_the_worker_can_use_the_network(use, listener):
    """The control for the tests above: the same calls succeed with no lock and no limit."""
    if WINDOWS and use == "listen":
        pytest.skip("Windows does not listen on a socket with no address")
    assert_done(use, ask("network", NO_LOCK[SYSTEM], use=use, port=listener))


@pytest.mark.parametrize("action", ["connect", "process", "signal_front"])
def test_without_the_lock_the_worker_can_reach_out(action, listener):
    if WINDOWS and action == "process":
        pytest.skip("the job refuses a second process with or without low integrity")
    assert_done(action, ask(action, NO_LOCK[SYSTEM], port=listener, pid=os.getpid()))


@pytest.mark.skipif(not WINDOWS, reason="low integrity and jobs are Windows")
def test_a_windows_worker_cannot_open_the_front_or_start_a_process():
    reply, _ = ask("signal_front", pid=os.getpid())
    assert reply == {"ok": True, "done": False, "denied": True}, reply
    reply, _ = ask("process")
    assert reply["done"] is False, reply


@pytest.mark.skipif(not WINDOWS, reason="what Windows does not hold")
def test_a_windows_worker_can_still_read_and_connect(tmp_path, listener):
    """The README says so; if this changes, the sentence has to."""
    assert_done("open_read", ask("open_read", **files(tmp_path)))
    assert_done("connect", ask("connect", port=listener))


@pytest.mark.skipif(not WINDOWS, reason="job objects are Windows")
def test_the_windows_job_holds_one_process_and_no_desktop():
    import ctypes
    from ctypes import wintypes

    from imperium_cas import limits_windows as windows

    spawner = make_spawner("sleep.py")
    proc = spawner.spawn(Limits())
    try:
        job = spawner.job(proc).job
        ui = wintypes.DWORD()
        windows.check(windows.KERNEL32.QueryInformationJobObject(job, 4, ctypes.byref(ui), 4, None))
        limits = windows.ExtendedLimits()
        windows.check(
            windows.KERNEL32.QueryInformationJobObject(
                job, 9, ctypes.byref(limits), ctypes.sizeof(limits), None
            )
        )
    finally:
        proc.kill()
        proc.wait()
        spawner.release(proc)
    assert ui.value == 0xFF
    assert limits.BasicLimitInformation.ActiveProcessLimit == 1


@pytest.mark.skipif(WINDOWS, reason="Unix resource limits")
def test_no_new_descriptor_process_or_file_growth():
    reply, _ = ask("rlimits")
    assert reply["limits"] == {
        name: [0, 0] for name in ("RLIMIT_CORE", "RLIMIT_NOFILE", "RLIMIT_NPROC", "RLIMIT_FSIZE")
    }


@pytest.mark.skipif(MAC, reason="macOS has no hard memory limit: the front polls (test_limits)")
def test_the_memory_limit_ends_a_worker_without_the_front_polling():
    reply, status = ask("memory", limits=Limits(memory_mib=256))
    assert reply is None and status == MEMORY, (reply, status)


def test_the_cpu_limit_ends_a_worker_without_the_front_polling():
    spawner = make_spawner("spin.py")
    proc = spawner.spawn(Limits(cpu_seconds=2))
    try:
        read_frame(proc.stdout, REPLY_CAP)
        spawner.arm(proc)
        proc.stdin.write(encode_frame({}, REQUEST_CAP))
        proc.stdin.close()
        try:
            status = proc.wait(60)
        except subprocess.TimeoutExpired:
            status = None
        exceeded = None if status is None else spawner.exceeded(proc, status)
    finally:
        proc.kill()
        proc.wait()
        spawner.release(proc)
        proc.stdout.close()
    if WINDOWS:
        assert exceeded == "cpu", status
    else:
        assert status in (CPU, -signal.SIGXCPU, -signal.SIGKILL), status


def alive(pid: int) -> bool:
    if WINDOWS:
        import ctypes
        from ctypes import wintypes

        kernel = ctypes.WinDLL("kernel32", use_last_error=True)
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel.OpenProcess(0x00100000, False, pid)  # SYNCHRONIZE
        if not handle:
            return False
        running = kernel.WaitForSingleObject(handle, 0) == 0x102  # WAIT_TIMEOUT
        kernel.CloseHandle(handle)
        return running
    try:
        if LINUX:
            return Path(f"/proc/{pid}/stat").read_text().rsplit(")", 1)[1].split()[0] != "Z"
        os.kill(pid, 0)
    except (ProcessLookupError, FileNotFoundError):
        return False
    return True


def test_a_killed_front_leaves_no_worker():
    """A busy worker."""
    front_killed()


def test_a_killed_front_leaves_no_idle_worker():
    """One that uses no CPU, so that no CPU limit can end it."""
    front_killed("idle")


def front_killed(*kind):
    cpu, within = 60, 1
    front = subprocess.Popen(  # noqa: S603 - a fixed interpreter and script
        [BASE_PYTHON, "-B", str(HERE / "orphan.py"), str(cpu), *kind],
        stdout=subprocess.PIPE,
        env=worker_env(),
    )
    pid = None
    try:
        pid = int(front.stdout.readline())
        assert alive(pid)
        front.kill()
        front.wait()
        deadline = time.monotonic() + within
        while alive(pid) and time.monotonic() < deadline:
            time.sleep(0.02)
        assert not alive(pid), "the worker outlived its front"
    finally:
        front.kill()
        front.wait()
        front.stdout.close()
        if pid is not None and alive(pid):
            os.kill(pid, signal.SIGTERM)


@pytest.mark.skipif(not LINUX, reason="the filter is Linux")
def test_the_filter_refuses_priority_futex_operations():
    reply, status = ask("priority_futex")
    assert reply == {"ok": True, "denied": True}, (reply, status)
    assert ask("priority_futex", ["seccomp"])[0] == {"ok": True, "denied": False}


@pytest.mark.skipif(not LINUX, reason="the filter is Linux")
def test_the_filter_ties_affinity_to_the_own_process():
    reply, status = ask("other_affinity", pid=os.getpid())
    assert reply is None and status == -SIGSYS, (reply, status)
    assert ask("other_affinity", ["seccomp"], pid=os.getpid())[0] == {"ok": True, "denied": False}


def test_a_worker_that_cannot_start_exits_4():
    spawner = make_spawner("lock_probe.py")

    def fail(limits):
        raise OSError("cannot start")

    spawner.spawn = fail
    status_, out, err = run(["run"], runner.single_use_pools(spawner))
    assert (status_, out) == (4, ""), err


def test_standard_input_that_never_ends_is_given_up():
    reader, writer = os.pipe()
    try:
        os.write(writer, b"{")
        with pytest.raises(cli.RequestError, match="did not end"):
            cli.read_input(reader, 0.5)
    finally:
        os.close(writer)  # ends the reader's thread


# --- A missing step: exit 4, no result ---

ONE = b'{"schema":"cas-request/1","calculations":[{"id":"a","function":"simplify",' + (
    b'"args":{"expression":"1"}}]}'
)


def lacking(*probe_options):
    return runner.single_use_pools(
        make_spawner("lock_probe.py", *probe_options), Limits(wall_seconds=90)
    )


def run(argv, make_pool, confinement=CONFINEMENT):
    return cli.execute(argv, lambda: ONE, confinement, make_pool)


@pytest.mark.parametrize("step", sorted(REQUIRED[SYSTEM]))
def test_a_worker_without_a_step_gets_no_request(step):
    status, out, err = run(["run"], lacking("--without", step))
    assert (status, out) == (4, ""), err
    named = err.removeprefix("unprotected: missing ").split(";")[0].split(", ")
    assert step in named and set(named) <= {step, "probe"}, err  # a lock gone fails its probe
    status, out, _ = run(["status"], lacking("--without", step))
    assert status == 4 and f"{step}: MISSING" in out, out


@pytest.mark.skipif(not LINUX, reason="the filter is per processor")
def test_another_processor_is_refused():
    status, out, err = run(["run"], lacking("--processor", "riscv64"))
    assert (status, out) == (4, ""), err
    assert "seccomp" in err


def test_without_the_front_rule_nothing_is_read(monkeypatch):
    monkeypatch.setattr(cli, "SYSTEM", "linux")

    def unread():
        raise AssertionError("the request was read")

    status, out, err = cli.execute(["run"], unread, "no-landlock", lacking())
    assert (status, out) == (4, "") and "front landlock" in err


def test_status_names_every_protection():
    status, out, err = run(["status", "--json"], runner.single_use_pools(isolated_spawner()))
    assert status == 0, out + err
    for step in REQUIRED[SYSTEM]:
        assert f'"{step}":true' in out


def test_a_worker_the_filter_ends_is_refused_not_crashed():
    if not LINUX:
        pytest.skip("the filter is Linux")
    pool = Pool(make_spawner("lock_probe.py"), Limits(wall_seconds=60), spare=False)
    try:
        reply = pool.call({"action": "socket"})
    finally:
        pool.close()
    assert reply["category"] == "refused", reply


# --- `--outer` ---


def no_own_worker(monkeypatch):
    def refuse(*args, **kwargs):
        raise AssertionError("the front started a worker of its own")

    monkeypatch.setattr(PosixSpawner, "start", refuse)


@pytest.mark.parametrize("name", ["broker", "seatbelt", "bwrap", "none", ""])
def test_another_systems_outer_value_exits_2(name):
    if name == cli.OUTER[SYSTEM]:
        pytest.skip("this system's own value")
    status, out, _ = run(["run", "--outer", name], None)
    assert (status, out) == (2, "")


def test_a_broker_variable_without_outer_is_refused(monkeypatch):
    monkeypatch.setenv("IMPERIUM_CAS_BROKER", "1,2")
    no_own_worker(monkeypatch)
    status, out, err = run(["run"], None)
    assert (status, out) == (2, "") and "--outer broker" in err


def as_windows(monkeypatch):
    monkeypatch.setattr(cli, "SYSTEM", "win32")


def test_outer_broker_without_the_variable_exits_4(monkeypatch):
    as_windows(monkeypatch)
    no_own_worker(monkeypatch)
    monkeypatch.delenv("IMPERIUM_CAS_BROKER", raising=False)
    status, out, err = run(["run", "--outer", "broker"], None)
    assert (status, out) == (4, ""), err


@pytest.mark.parametrize("replies", [b"", b"ok nonsense\n", b"err no\n", b"ok spawn 1 x 2 3\n"])
def test_outer_broker_with_a_dead_or_wrong_broker_exits_4(monkeypatch, replies):
    import io

    as_windows(monkeypatch)
    no_own_worker(monkeypatch)
    monkeypatch.setenv("IMPERIUM_CAS_BROKER", "1,2")
    client = BrokerClient(io.BytesIO(replies), io.BytesIO(), lambda handle, writable: None)
    monkeypatch.setattr(BrokerClient, "from_environment", classmethod(lambda cls: client))
    status, out, err = run(["run", "--outer", "broker"], None)
    assert (status, out) == (4, ""), err


def test_another_confinement_behind_the_interface_changes_no_text(tmp_path):
    """A spawner with its own requirement: help, function list and exit codes stay the same."""

    class Container(PosixSpawner):
        pass

    before = cli.execute(["functions", "--json"], lambda: b"", CONFINEMENT)
    command = isolated_command("imperium_cas.worker")
    other = Container(
        command=command, env=worker_env(), unlimited_on_windows=True, required=["box"]
    )
    status, out, err = run(["run"], runner.single_use_pools(other, Limits(wall_seconds=90)))
    assert (status, out) == (4, "") and "missing box" in err
    assert cli.execute(["functions", "--json"], lambda: b"", CONFINEMENT) == before
    assert cli.execute(["nothing"], lambda: b"", CONFINEMENT)[::2] == (2, cli.USAGE + "\n")


# --- The real spawner and the real command ---


def test_the_real_spawner_gives_the_worker_the_production_environment(monkeypatch):
    monkeypatch.setenv("CAS_SECRET", "not for a worker")
    spawner = runner.standalone_spawner()
    # From a Windows venv the base interpreter is started: the venv's is a second process.
    python = BASE_PYTHON if sys.platform == "win32" else sys.executable
    assert spawner.command == [python, "-I", "-B", "-m", "imperium_cas.worker"]
    command = isolated_command("lock_probe")
    workers = os.path.join(TESTS, "workers")
    command[-1] = f"import sys; sys.path.append({workers!r})\n{command[-1]}"
    spawner.command[:] = command
    pool = Pool(spawner, Limits(wall_seconds=90), spare=False)
    try:
        reply = pool.call({"action": "environment"})
    finally:
        pool.close()
    assert reply["ok"], reply
    assert "CAS_SECRET" not in reply["names"] and "PATH" not in reply["names"], reply


def installed(folder: Path) -> str:
    """An interpreter that finds the package through a `.pth` file, as setup will arrange."""
    import sysconfig

    venv.create(folder, with_pip=False, symlinks=True)
    version = f"python{sys.version_info.major}.{sys.version_info.minor}"
    site = folder / "lib" / version / "site-packages"
    site.joinpath("cas.pth").write_text(f"{SRC}\n{sysconfig.get_paths()['purelib']}\n")
    return str(folder / "bin" / "python")


def command_line(prefix: list[str], folder: Path, *argv: str):
    python = installed(folder / "env")
    return subprocess.run(  # noqa: S603 - a fixed interpreter and module
        [*prefix, python, "-I", "-B", "-m", "imperium_cas", *argv],
        input=ONE,
        capture_output=True,
        env={},
        cwd=folder,
        timeout=WORKER_TIMEOUT,
        check=False,
    )


@pytest.mark.skipif(WINDOWS, reason="a venv's python.exe on Windows is a second process")
def test_the_command_as_installed_runs_with_every_protection(tmp_path):
    done = command_line([], tmp_path, "run")
    assert done.returncode == 0, done.stderr
    assert done.stdout == b"a: 1\ncomplete: 1 of 1, 0 failed\n"


@pytest.mark.skipif(not MAC, reason="Seatbelt is macOS")
def test_inside_another_seatbelt_profile_it_has_every_protection_or_refuses(tmp_path):
    outer = ["/usr/bin/sandbox-exec", "-p", "(version 1)(allow default)"]
    done = command_line(outer, tmp_path / "nested", "run")
    assert done.returncode in (0, 4), done.stderr
    assert done.returncode == 0 or done.stdout == b""
    done = command_line(outer, tmp_path / "claimed", "run", "--outer", "seatbelt")
    assert (done.returncode, done.stdout) == (4, b""), done.stderr


@pytest.mark.skipif(not MAC, reason="only macOS has no hard memory limit")
def test_the_front_poll_ends_a_worker_over_its_memory():
    pool = Pool(make_spawner("lock_probe.py"), Limits(memory_mib=256, wall_seconds=60), spare=False)
    try:
        reply = pool.call({"action": "memory"})
    finally:
        pool.close()
    assert reply.get("limit") == "memory", reply
