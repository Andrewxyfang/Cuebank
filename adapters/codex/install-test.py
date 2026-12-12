"""Exercise the shipped ZIP in a disposable Codex home, without model requests."""
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
from zipfile import ZipFile

root = Path(__file__).resolve().parents[2]
codex = shutil.which("codex.cmd" if os.name == "nt" else "codex")
if not codex:
    raise SystemExit("Codex CLI required")
with tempfile.TemporaryDirectory(prefix="cuebank-install-") as temp:
    home = Path(temp).resolve()
    market = home / "Cuebank ZIP"
    with ZipFile(root / "downloads/Cuebank-DSH-Codex.zip") as archive:
        archive.extractall(market)
    (home / "codex").mkdir()
    env = dict(os.environ, USERPROFILE=str(home), HOME=str(home),
               CODEX_HOME=str(home / "codex"), CUEBANK_TEST_EXPERTS="1")
    env.pop("DSH_INSTALL_DIR", None)

    def run(*args, capture=False):
        return subprocess.run(args, cwd=root, env=env, check=True, text=True,
                              encoding="utf8", stdout=subprocess.PIPE if capture else None).stdout

    actual = run("node", "-p", "require('node:os').homedir()", capture=True)
    if Path(actual.strip()).resolve() != home:
        raise RuntimeError("Isolated home unavailable")
    run("node", market / "install.mjs")
    runtime = home / ".cuebank-experts/runtime"
    marker = runtime / "node_modules" / "reuse-check.txt"
    marker.write_text("keep", encoding="utf8")
    run("node", market / "install.mjs")
    if marker.read_text(encoding="utf8") != "keep":
        raise RuntimeError("Repeat install overwrote dependencies")
    servers = json.loads(run(codex, "mcp", "list", "--json", capture=True))
    server = next(s for s in servers if s["name"] == "cuebank" and s["enabled"])
    plugin = Path(server["transport"]["cwd"]).resolve()
    if home not in plugin.parents:
        raise RuntimeError("Unexpected plugin path")
    env["CUEBANK_TEST_PLUGIN"] = str(plugin)
    run("node", "adapters/codex/test.mjs")
    env["DSH_INSTALL_DIR"] = str(runtime)
    run("node", "tests/expert-runtime-test.mjs")
