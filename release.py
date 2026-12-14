"""Build one clean marketplace ZIP with a dual-host plugin directory."""
import json
import os
import subprocess
import tempfile
from pathlib import Path
from zipfile import ZIP_DEFLATED, ZIP_STORED, ZipFile

root = Path(__file__).resolve().parent
version = json.loads((root / "package.json").read_text(encoding="utf8"))["version"]
output = root / "downloads" / "Cuebank-DSH-Codex.zip"
output.parent.mkdir(exist_ok=True)
with tempfile.TemporaryDirectory(dir=root) as tmp:
    folder = Path(tmp)
    subprocess.run(["node", "adapters/codex/build.mjs"], cwd=root, check=True,
                   env=dict(os.environ, CUEBANK_BUILD_DIR=folder.as_posix()))
    archive = folder / output.name
    files = sorted(p for p in folder.rglob("*") if p.is_file())
    with ZipFile(archive, "w", ZIP_DEFLATED) as z:
        for path in files:
            z.write(path, path.relative_to(folder), compress_type=ZIP_STORED if path.suffix in {'.mp4','.png'} else ZIP_DEFLATED)
    with ZipFile(archive) as z:
        if z.testzip():
            raise ValueError("Invalid archive")
        z.getinfo(".agents/plugins/marketplace.json")
        for file in ("install.mjs", "install.cmd", "experts/package.json", "experts/package-lock.json"):
            z.getinfo(file)
        z.getinfo("LICENSE")
        z.getinfo("plugins/cuebank/LICENSE")
        for name in ("package.json", "cordis.patch.yml", "index.js", "src/client.js",
                     ".codex-plugin/plugin.json", ".mcp.json", "adapters/codex/server.mjs",
                     "src/design/expert-loader.js", "src/design/expert-models.js",
                     "src/design/expert-runtime.js", "seed/modes.json"):
            z.getinfo("plugins/cuebank/" + name)
        for preset in json.loads(z.read("plugins/cuebank/seed/modes.json"))["modes"]:
            for asset in ("SKILL.md", "config.json"):
                z.getinfo(f"plugins/cuebank/seed/{preset['id']}/{asset}")
    archive.replace(output)
print(version, output)
