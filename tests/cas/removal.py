"""The removal rule: each protection's test must notice when the protection is gone.

For each entry of `protections.json` that applies to this system, the named test must pass on a
copy of the tool and its tests, and fail by its own assertion once the entry's edit is made to
the copy. An import error, any other error or a skip does not count. Every row of the README's
protection table needs an entry for each system it names. Exit status 0 only if all hold.
"""

import json
import re
import shutil
import subprocess
import sys
import tempfile
import xml.etree.ElementTree as ElementTree
from pathlib import Path

TESTS = Path(__file__).resolve().parent
ROOT = TESTS.parents[1]
TOOL = Path("plugins/imperium-cas/tools/cas")
SYSTEM = {"linux": "linux", "win32": "windows", "darwin": "macos"}[sys.platform]
# How pytest starts the message of a failure that is the test's own assertion.
OWN = ("assert", "AssertionError", "Failed: DID NOT RAISE")


def claimed(readme: str) -> set[tuple[str, str, str]]:
    """`(id, protection, system)` for each row `| P1 | protection | systems |` of the README."""
    found = set()
    for line in readme.splitlines():
        cells = [cell.strip() for cell in line.strip().strip("|").split("|")]
        if len(cells) == 3 and cells[0][:1] == "P" and cells[0][1:].isdigit():
            found |= {(cells[0], cells[1], system.strip()) for system in cells[2].split(",")}
    return found


def missing(entries: list[dict], readme: str) -> list[str]:
    """Rows of the table without an entry, and entries without a row."""
    have = {(e["id"], e["protection"], system) for e in entries for system in e["systems"]}
    return [f"not in both the table and protections.json: {row}" for row in have ^ claimed(readme)]


def node_outcome(copy: Path, test: str) -> str:
    """`outcome` for a test of `node --test`, named `file::name`."""
    file, name = test.split("::")
    command = [shutil.which("node"), "--test", "--test-reporter=tap"]
    command += [f"--test-name-pattern=^{re.escape(name)}$", str(copy / "tests" / "cas" / file)]
    done = subprocess.run(command, cwd=copy, capture_output=True, check=False, timeout=300)  # noqa: S603
    text = done.stdout.decode("utf-8", "replace")
    counts = dict(re.findall(r"^# (pass|fail) (\d+)$", text, re.MULTILINE))
    if counts == {"pass": "1", "fail": "0"} and done.returncode == 0:
        return "passed"
    if counts == {"pass": "0", "fail": "1"} and "ERR_ASSERTION" in text:
        return "asserted"
    return f"status {done.returncode}, {counts}"


def outcome(copy: Path, test: str) -> str:
    """`passed`, `asserted`, or what else happened."""
    if ".test.mjs::" in test:
        return node_outcome(copy, test)
    report = copy / "report.xml"
    report.unlink(missing_ok=True)
    command = [sys.executable, "-B", "-m", "pytest", f"{copy / 'tests' / 'cas'}/{test}", "-q"]
    command += ["-p", "no:cacheprovider", "-c", str(copy / TOOL / "pyproject.toml")]
    command += ["--rootdir", str(copy), f"--junitxml={report}"]
    done = subprocess.run(command, cwd=copy / TOOL, capture_output=True, check=False, timeout=300)  # noqa: S603
    if not report.exists():
        return f"no report, status {done.returncode}"
    cases = list(ElementTree.parse(report).getroot().iter("testcase"))  # noqa: S314 - our own file
    if len(cases) != 1:
        return f"{len(cases)} tests ran, status {done.returncode}"
    children = [child for child in cases[0] if child.tag in ("failure", "error", "skipped")]
    if not children:
        return "passed" if done.returncode == 0 else f"status {done.returncode}"
    message = children[0].get("message", "")
    if [child.tag for child in children] == ["failure"] and message.startswith(OWN):
        return "asserted"
    return f"{children[0].tag}: {message[:300]}"


def check(entry: dict, copy: Path) -> str | None:
    """What is wrong with the entry, or `None`."""
    source = copy / entry["file"]
    original = source.read_text(encoding="utf-8")
    if original.count(entry["remove"]) != 1:
        return "the text to remove is not there exactly once"
    before = outcome(copy, entry["test"])
    if before != "passed":
        return f"the test does not pass on the original: {before}"
    source.write_text(original.replace(entry["remove"], entry["with"]), encoding="utf-8")
    try:
        after = outcome(copy, entry["test"])
    finally:
        source.write_text(original, encoding="utf-8")
    return None if after == "asserted" else f"removed, and the test did not notice: {after}"


def main() -> int:
    entries = json.loads((TESTS / "protections.json").read_text(encoding="utf-8"))
    faults = missing(entries, (ROOT / TOOL / "README.md").read_text(encoding="utf-8"))
    with tempfile.TemporaryDirectory(ignore_cleanup_errors=True) as folder:
        copy = Path(folder).resolve()
        ignore = shutil.ignore_patterns(".venv", "__pycache__", ".*_cache", ".hypothesis")
        shutil.copytree(ROOT / TOOL, copy / TOOL, ignore=ignore)
        shutil.copytree(TESTS, copy / "tests" / "cas", ignore=ignore)
        for entry in entries:
            if SYSTEM not in entry["systems"]:
                continue
            fault = check(entry, copy)
            name = f"{entry['id']} {entry['protection']}"
            print(f"{name}: {fault or 'removed, and its test failed'}", flush=True)
            if fault:
                faults.append(f"{name}: {fault}")
    for fault in faults:
        print(f"FAIL {fault}")
    return 1 if faults else 0


if __name__ == "__main__":
    sys.exit(main())
