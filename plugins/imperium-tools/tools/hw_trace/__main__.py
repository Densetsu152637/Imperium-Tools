"""Run with python -B path/to/hw_trace capture|report --help."""

import argparse
import math
import os
import sys
from pathlib import Path

if not __package__:  # Python's directory entry point puts hw_trace itself on sys.path.
    sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from hw_trace.capture import IncompleteCapture, capture
from hw_trace.core import Plan
from hw_trace.storage import LimitExceeded


def _pid(value: str) -> int:
    if value == "self":
        return os.getpid()
    if not value.isascii() or not value.isdecimal() or len(value) > 10:
        raise argparse.ArgumentTypeError("use a PID or self")
    return int(value)


def _parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(
        prog="hw_trace", description="Record hardware counters or graph a local trace."
    )
    commands = parser.add_subparsers(dest="command", required=True)
    record = commands.add_parser("capture", help="record Windows or Linux hardware activity")
    record.add_argument("--duration", type=float, required=True, metavar="SECONDS")
    record.add_argument("--interval-ms", type=int, default=500, help="default 500 (2 Hz)")
    record.add_argument("--pid", type=_pid, action="append", default=[], help="repeat a PID or self")
    record.add_argument("--os-only", action="store_true", help="exclude direct NVIDIA driver calls")
    record.add_argument("--out", type=Path, required=True, help="new JSONL file")
    report = commands.add_parser("report", help="create a standalone HTML graph without sampling")
    report.add_argument("trace", type=Path)
    report.add_argument("--out", type=Path, required=True, help="new HTML file")
    report.add_argument("--from", dest="start", type=float, default=0, metavar="SECONDS")
    report.add_argument("--to", dest="stop", type=float, metavar="SECONDS")
    report.add_argument("--expect", action="append", default=[], metavar="SCOPE/METRIC=VALUE",
                        help="reference in native units, e.g. sum/cpu=25 or machine/ram=4096")
    return parser


def main(argv: list[str] | None = None) -> int:
    """Provide safe diagnostics and distinct failure, cancellation and limit exit codes."""
    args = _parser().parse_args(argv)
    try:
        if args.command == "capture":
            if not math.isfinite(args.duration) or not 0 < args.duration <= 86400:
                raise ValueError("duration must be a positive number of seconds up to 86400")
            plan = Plan(round(args.duration * 1000), tuple(args.pid), args.interval_ms)
            count = capture(plan, args.out, args.os_only)
            print(f"Recorded {count} host observations, {len(plan.pids)} selected processes.")
        else:
            from hw_trace.report import report

            report(args)
            print("Saved offline hardware report.")
        return 0
    except KeyboardInterrupt:
        print("Cancelled. A partial file may remain. Use another output name.", file=sys.stderr)
        return 130
    except LimitExceeded as error:
        print(f"Stopped at a size limit. {error}. Try a shorter capture.", file=sys.stderr)
        return 3
    except IncompleteCapture as error:
        print(error, file=sys.stderr)
        return 4
    except FileExistsError:
        print("Output already exists. Choose a new file.", file=sys.stderr)
    except OSError:
        print("Cannot open counters or file. Check local paths and permissions.", file=sys.stderr)
    except ValueError as error:
        print(f"Invalid input. {error}", file=sys.stderr)
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
