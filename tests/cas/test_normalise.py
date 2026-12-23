"""The Node normalising and the Python parser read the same signs the same way.

Listed differences: `pi` gets its own spaces, two superscripts in a row make one number, and the
less-or-equal signs are refused (write `Le` or `Ge`).
"""

import json
import re
import shutil
import subprocess
from pathlib import Path

from imperium_cas.parse import UNICODE_OPERATORS, UNICODE_SUPERSCRIPTS, parse

SCRIPT = (
    Path(__file__).resolve().parents[2] / "plugins/imperium-cas/tools/cas/node/normalise.mjs"
).as_uri()


def normalised(texts: list[str]) -> list[str]:
    program = (
        f"import {{ normalise }} from {json.dumps(SCRIPT)};"
        "let input = ''; for await (const chunk of process.stdin) input += chunk;"
        "process.stdout.write(JSON.stringify(JSON.parse(input).map((t) => normalise(t).text)));"
    )
    done = subprocess.run(  # noqa: S603 - Node on a fixed program
        [shutil.which("node"), "--input-type=module", "-e", program],
        input=json.dumps(texts).encode(),
        capture_output=True,
        check=True,
    )
    return json.loads(done.stdout)


def shape(text: str) -> str:
    """The tree without the positions, which a longer spelling moves."""
    return re.sub(r"pos=\d+", "", repr(parse(text)))


def test_the_same_signs_give_the_same_formula():
    spelled = {"<=", ">="}  # refused by the normalising
    texts = [f"x {sign} y" for sign, read in UNICODE_OPERATORS.items() if read not in spelled]
    texts += [f"x{sign} + 1" for sign in UNICODE_SUPERSCRIPTS]
    for text, result in zip(texts, normalised(texts), strict=True):
        assert shape(result) == shape(text), (text, result)
