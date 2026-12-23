"""The front's checker agrees with `jsonschema` on the function schemas."""

import jsonschema
import pytest

from imperium_cas.checker import KEYWORDS, problem
from imperium_cas.schemas import FUNCTION_SCHEMAS

# A value of every shape, used both as a whole argument object and as each argument.
VALUES = [
    None,
    True,
    False,
    0,
    1,
    1.0,
    1.5,
    -1,
    20,
    21,
    50,
    51,
    1000,
    1001,
    10**30,
    "",
    "x",
    "x_1",
    "x\n",
    "x\r\n",
    "x\u2028",
    "\nx",
    "x__1",
    "x_",
    "1x",
    "x" * 100,
    "x" * 16384,
    "x" * 16385,
    "complex",
    "both",
    "+",
    "det",
    [],
    ["x"],
    ["x\n"],
    ["x"] * 10,
    ["x"] * 11,
    [1],
    [["x"]],
    {},
    {"x": "1"},
    {"x\n": "1"},
    {"x": 1},
    {"x": []},
    {"x": ["real"]},
    {"x": ["real", "odd"]},
    {"x": "real"},
    {"": ["real"]},
    {"x\n": ["real"]},
]


def samples(schema: dict):
    """Each value as the whole argument object, then as each property of a valid one."""
    yield from VALUES
    valid = {name: sample(schema["properties"][name]) for name in schema["required"]}
    yield valid
    yield {**valid, "other": "x"}
    for name in schema["properties"]:
        for value in VALUES:
            yield {**valid, name: value}
    for name in schema["required"]:
        yield {key: value for key, value in valid.items() if key != name}


def sample(schema: dict):
    if "enum" in schema:
        return schema["enum"][0]
    return ["x"] if schema["type"] == "array" else "x"


@pytest.mark.parametrize("function", FUNCTION_SCHEMAS)
def test_the_checker_agrees_with_jsonschema(function):
    schema = FUNCTION_SCHEMAS[function]["input_schema"]
    jsonschema.Draft202012Validator.check_schema(schema)
    validator = jsonschema.Draft202012Validator(schema)
    valid = invalid = 0
    for value in samples(schema):
        expected = validator.is_valid(value)
        assert (problem(schema, value) is None) == expected, repr(value)[:200]
        valid += expected
        invalid += not expected
    assert valid and invalid


def used_keywords(schema: dict) -> set[str]:
    found = set(schema)
    inner = list(schema.get("properties", {}).values())
    inner += [schema[k] for k in ("items", "propertyNames", "additionalProperties") if k in schema]
    for part in inner:
        if isinstance(part, dict):
            found |= used_keywords(part)
    return found


def test_the_schemas_use_only_keywords_the_checker_has():
    for entry in FUNCTION_SCHEMAS.values():
        assert used_keywords(entry["input_schema"]) <= KEYWORDS
