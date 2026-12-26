"""Reject remote and redirected Windows paths before opening a private trace."""

import ctypes as c
import os
import stat
from collections.abc import Callable
from pathlib import Path, PureWindowsPath

_LOCAL_DRIVES = frozenset({2, 3, 6})  # Removable, fixed, RAM disk.


def _drive_type(root: str) -> int:
    kernel = c.WinDLL("kernel32.dll", winmode=0x00000800)
    kind = kernel.GetDriveTypeW
    kind.restype = c.c_uint32
    kind.argtypes = [c.c_wchar_p]
    return kind(root)


def _redirected(part: PureWindowsPath) -> bool:
    return bool(os.lstat(part).st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT)


def check_windows(
    path: PureWindowsPath,
    drive_type: Callable[[str], int],
    redirected: Callable[[PureWindowsPath], bool],
) -> None:
    """Require an absolute local volume and refuse every reparse point, including junctions."""
    if not path.is_absolute() or len(path.drive) != 2 or not path.drive[0].isalpha():
        raise ValueError("select a local drive for hardware traces")
    if ":" in str(path)[2:] or drive_type(path.anchor) not in _LOCAL_DRIVES:
        raise ValueError("select a local, unmapped drive for hardware traces")
    # Walk outward from the confirmed local root. Resolving all links up front
    # could itself reach a remote share before its destination was checked.
    for component in (*reversed(path.parents), path):
        try:
            if redirected(component):
                raise ValueError("choose a trace path without links or junctions")
        except FileNotFoundError:
            if component != path:
                raise


def local_path(path: Path) -> Path:
    """Return the checked absolute path. Local directory ownership remains trusted."""
    if str(path).startswith(("//", "\\\\")):
        raise ValueError("use a local regular file")
    if os.name != "nt":
        return path
    absolute = Path(os.path.abspath(path))
    check_windows(PureWindowsPath(absolute), _drive_type, _redirected)
    return absolute
