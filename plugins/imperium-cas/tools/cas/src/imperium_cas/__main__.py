"""The entry point: `python -I -B -m imperium_cas`. Not usable yet: it has no front.

The Landlock execute rule is applied by the first statements here, before any other import
and before stdin is read; `tests/cas/test_landlock.py` checks both. Then the command ends
with exit code 2: nothing reads a request yet.
"""

from imperium_cas.landlock import confine  # noqa: I001 - must stay first

CONFINEMENT = confine()

import sys  # noqa: E402 - after the ruleset, on purpose

from imperium_cas.landlock import require_confined  # noqa: E402 - after the ruleset, on purpose


def serve() -> None:
    """Check the Landlock record before any read, then end: there is no front yet."""
    require_confined()
    sys.stderr.write("imperium_cas: not usable yet: there is no command\n")
    raise SystemExit(2)


if __name__ == "__main__":
    serve()
