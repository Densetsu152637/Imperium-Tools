"""The package imports no MCP SDK and none of what only the MCP front needed."""

import ast

from layout import PACKAGE

BANNED = {"mcp", "mcp_types", "anyio", "jsonschema"}


def imported(tree: ast.Module) -> set[str]:
    """The top-level names of every absolute import, wherever it stands."""
    names = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            names |= {alias.name.split(".")[0] for alias in node.names}
        elif isinstance(node, ast.ImportFrom) and node.level == 0:
            names.add((node.module or "").split(".")[0])
    return names


def test_no_module_of_the_package_imports_a_banned_name():
    modules = sorted(PACKAGE.rglob("*.py"))
    assert len(modules) > 10
    found = {
        path.name: sorted(imported(ast.parse(path.read_text(encoding="utf-8"))) & BANNED)
        for path in modules
    }
    assert {name: names for name, names in found.items() if names} == {}


def test_the_reader_sees_every_form():
    source = "import mcp.types\nfrom anyio import x\ndef f():\n    import jsonschema\n"
    assert imported(ast.parse(source)) == {"mcp", "anyio", "jsonschema"}
