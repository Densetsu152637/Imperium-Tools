"""The Node normalising and the Python parser read the same signs the same way.

Listed differences: `pi` gets its own spaces, two superscripts in a row make one number, and the
less-or-equal signs are refused (write `Le` or `Ge`).
"""

import json
import re
import shutil
import subprocess
from pathlib import Path

from imperium_cas.build import Builder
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


# Input, and the plain writing with the same value; `None`: refused, never rewritten.
REWRITINGS = [
    ("2\u2062x", "2*x"),
    ("(x+1)\u2062(x-1)", "(x+1)*(x-1)"),
    ("2\u20623", None),
    ("a/2\u2062x", None),
    ("2*\u2062x", None),
    ("2\u2063x", None),
    ("2\u2064(1/2)", None),
    ("x\u2064y", None),
    ("sin\u2061(x)", "sin(x)"),
    ("2*\u200b*3", None),
    ("x!\u200b=1", None),
    ("x \u00ad1", None),
    ("x\u202e - 1", None),
    ("1 000", None),
    ("1\u00a0000 + 1", None),
    ("1,5", "1,5"),
    ("1,000", "1,000"),
    ("1\u2019000", None),
    ("x \u2212 1", "x - 1"),
    ("5 \u2212 3", "5 - 3"),
    ("x \u2013 1", "x - 1"),
    ("1\u20135", None),
    ("5 \u2013 3", None),
    ("3\u00b714", None),
    ("a \u00b7 b", "a*b"),
    ("2\u00d7\u00d73", None),
    ("a\u00f7b + 1", "a/b + 1"),
    ("a\u00f7(2*x)", "a/(2*x)"),
    ("a\u00f72x", None),
    ("a\u00f7b(c)", None),
    ("2\u00bd", None),
    ("\u00bd", None),
    ("f\u2032(x)", None),
    ("90\u00b0", None),
    ("2\u03c0", "2*pi"),
    ("\u03c02", None),
    ("2\u221e", None),
    ("-\u221e", "-oo"),
    ("x\u00b2 - 1", "x^2 - 1"),
    ("x\u00b2y", "x^2*y"),
    ("x\u207b\u00b9", "x^(-1)"),
    ("x\u00b3!", None),
    ("x! \u00b2", None),
    ("x\u00b2^3", None),
    ("x^\u00b2", None),
    ("x\u00b2**3", None),
    ("x\u00b2\u207b\u00b9", None),
    ("x\u00b2.5", None),
    ("x\u00b2e3", None),
    ("sin\u00b2(x)", None),
    ("exp\u00b2(x)", None),
    ("erf\u00b2(4)", None),
    ("gamma\u00b2 (x)", None),
    ("sqrt\u00b2(x)", None),
    ("Abs\u00b2 (x)", None),
    ("x\u00b2 (y+1)", None),  # a name may be a function: refused
    ("(x)\u00b2(y)", "x^2*y"),
    ("x\u00b2 != 3", "x^2 != 3"),
    ("x\u00b23", None),
]


def test_every_rewriting_keeps_the_value_or_is_refused():
    program = (
        f"import {{ normalise }} from {json.dumps(SCRIPT)};"
        "let input = ''; for await (const chunk of process.stdin) input += chunk;"
        "const one = (t) => { try { return normalise(t).text; }"
        " catch (error) { if (error.constructor.name !== 'Refused') throw error; return null; } };"
        "process.stdout.write(JSON.stringify(JSON.parse(input).map(one)));"
    )
    done = subprocess.run(  # noqa: S603 - Node on a fixed program
        [shutil.which("node"), "--input-type=module", "-e", program],
        input=json.dumps([row[0] for row in REWRITINGS]).encode(),
        capture_output=True,
        check=True,
    )
    for (text, meant), result in zip(REWRITINGS, json.loads(done.stdout), strict=True):
        if meant is None or result is None:
            assert result == meant, (text, result)
        elif "," in meant:
            assert result == meant, (text, result)  # not rewritten: the parser decides
        else:
            assert value(result) == value(meant), (text, result)


def value(text: str):
    """What the tool builds from the formula."""
    return Builder({}).build(parse(text))
