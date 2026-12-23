"""Where the package under test lives: the tool folder of the plugin."""

from pathlib import Path

TOOL = Path(__file__).resolve().parents[2] / "plugins" / "imperium-cas" / "tools" / "cas"
PACKAGE = TOOL / "src" / "imperium_cas"
