"""A test-only worker with no parser and no audit hook: it tries the thing it is asked for.

Only the operating system's lock stands between the request and the system, so what is refused
here is refused by the lock. `--without NAME` (repeatable, first on the command line) leaves that
step out: the step's function then does nothing and reports failure. `--processor NAME` says the
machine is that processor. `--hook` (given as `--hook on`) keeps the worker's audit hook.
"""

import errno
import os
import socket
import subprocess
import sys

from imperium_cas import lockdown, worker

# Looked up before the lock: the filter lets no `uname` or library load through.
if sys.platform.startswith("linux"):
    FUTEX = {"x86_64": 202, "aarch64": 98}.get(lockdown.machine())
    LIBC = __import__("ctypes").CDLL(None, use_errno=True)

STEPS = {
    "parent_death": "parent_death",
    "landlock": "landlock_files",
    "seccomp": "seccomp",
    "seatbelt": "seatbelt",
    "low_integrity": "low_integrity",
    "rlimits": "zero_limits",
    "probe": "prove",
}


def opened_for_writing(path: str, flags: int = 0) -> None:
    os.close(os.open(path, os.O_WRONLY | flags))


def open_process(pid: int) -> None:
    """Windows: open the front with the rights that would let a worker change it."""
    import ctypes
    from ctypes import wintypes

    kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    kernel.OpenProcess.restype = wintypes.HANDLE
    if not kernel.OpenProcess(0x0001 | 0x0020, False, pid):  # terminate, write memory
        raise ctypes.WinError(ctypes.get_last_error())


def start_process() -> None:
    if sys.platform == "win32":
        subprocess.run([sys.executable, "-I", "-c", "0"], check=True)  # noqa: S603
        return
    child = os.fork()
    if child == 0:
        os._exit(0)
    os.waitpid(child, 0)


def attempt(action: str, request: dict) -> None:
    path = request.get("path")
    if action == "open_read":
        with open(path, "rb") as file:
            file.read(1)
    elif action == "open_write":
        opened_for_writing(path)
    elif action == "create":
        opened_for_writing(path + ".new", os.O_CREAT)
    elif action == "truncate":
        os.truncate(path, 0)
    elif action == "link":
        os.link(path, path + ".hard")
    elif action == "symlink":
        os.symlink(path, path + ".soft")
    elif action == "chmod":
        os.chmod(path, 0o444)
    elif action == "chown":
        os.chown(path, -1, -1)
    elif action == "utime":
        os.utime(path, (1, 1))
    elif action == "mkdir":
        os.mkdir(path + ".made")
    elif action == "rmdir":
        os.rmdir(request["empty"])
    elif action == "rename":
        os.rename(path, path + ".moved")
    elif action == "delete":
        os.unlink(path)
    elif action == "socket":
        socket.socket().close()
    elif action == "connect":
        # The address as bytes: a `str` would import the `idna` codec, which opens a file.
        with socket.socket() as client:
            client.settimeout(10)
            client.connect((b"127.0.0.1", request["port"]))
    elif action == "process":
        start_process()
    elif action == "signal_front":
        if sys.platform == "win32":
            open_process(request["pid"])
        else:
            os.kill(request["pid"], 0)


def narrowed(action: str, request: dict) -> dict:
    """Linux: an operation or a target the filter does not allow."""
    import ctypes

    if action == "other_affinity":
        os.sched_getaffinity(request["pid"])
        return {"ok": True, "denied": False}
    word = ctypes.c_uint32(0)
    # 8: try to take a priority-inheritance lock that nobody holds.
    done = LIBC.syscall(FUTEX, ctypes.byref(word), 8 | 128, 0, None, None, 0)
    return {"ok": True, "denied": done != 0 and ctypes.get_errno() == lockdown.EPERM}


def network(use: str, port: int) -> dict:
    """One use of the network, saying whether making the socket or using it was refused, and
    with which error: the error tells the layers apart (`EPERM` a sandbox, `EMFILE` the
    descriptor limit)."""
    stage = "create"
    kind = socket.SOCK_DGRAM if use == "udp_send" else socket.SOCK_STREAM
    try:
        with socket.socket(socket.AF_INET, kind) as made:
            stage = "use"
            made.settimeout(10)
            # Addresses as bytes, as in `connect` below: no codec is imported.
            if use == "connect":
                made.connect((b"127.0.0.1", port))
            elif use == "bind":
                made.bind((b"127.0.0.1", 0))
            elif use == "listen":  # with no bind first: the system then picks the port
                made.listen(1)
            elif use == "udp_send":
                made.sendto(b"x", (b"127.0.0.1", port))
    except OSError as exc:
        return {"ok": True, "done": False, "stage": stage, "errno": errno.errorcode.get(exc.errno)}
    return {"ok": True, "done": True}


def probe(request: dict) -> dict:
    if "tool" in request:  # the front sent a calculation: answer like a worker would
        return {"ok": True, "text": "reached", "latex": "", "kind": "expression"}
    action = request.get("action")
    if action == "environment":
        return {"ok": True, "names": sorted(os.environ)}
    if action == "network":
        return network(request["use"], request.get("port", 0))
    if action == "rlimits":
        import resource

        kinds = ("RLIMIT_CORE", "RLIMIT_NOFILE", "RLIMIT_NPROC", "RLIMIT_FSIZE")
        found = {name: resource.getrlimit(vars(resource)[name]) for name in kinds}
        return {"ok": True, "limits": found}
    if action == "descriptor_commands":
        import fcntl

        passed = []
        for command in range(1100):  # past the last command Linux defines
            try:
                fcntl.fcntl(1, command, 0)
            except PermissionError:
                continue
            except OSError:
                pass  # the kernel answered, so the filter let it through
            passed.append(command)
        return {"ok": True, "passed": passed}
    if action in ("priority_futex", "other_affinity"):
        return narrowed(action, request)
    if action == "memory":
        chunks = []
        while len(chunks) < 192:  # 3 GiB: stop there if no limit does
            chunks.append(b"\x5a" * (16 * 1024 * 1024))
        return {"ok": True, "done": True}
    try:
        attempt(action, request)
    except PermissionError:
        return {"ok": True, "done": False, "denied": True}
    except (OSError, subprocess.CalledProcessError) as exc:
        return {"ok": True, "done": False, "denied": False, "error": type(exc).__name__}
    return {"ok": True, "done": True}


def no_hook(*args, **kwargs) -> None:
    worker.STATE["audit_hook"] = True


def main() -> None:
    argv = sys.argv[1:]
    hooked = False
    while argv[:1] in (["--without"], ["--processor"], ["--hook"]):
        option, value, argv = argv[0], argv[1], argv[2:]
        if option == "--hook":
            hooked = True
        elif option == "--processor":
            lockdown.machine = lambda name=value: name
        else:
            mac_watch = value == "parent_death" and sys.platform == "darwin"
            setattr(lockdown, "watch_parent" if mac_watch else STEPS[value], lambda *args: False)
    if not hooked:
        worker.install_audit_hook = no_hook
    worker.run(probe, argv)


if __name__ == "__main__":
    main()
