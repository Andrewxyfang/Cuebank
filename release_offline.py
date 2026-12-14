"""Refresh the shipped Windows offline baseline after running release.py."""
from hashlib import sha256
import json
from pathlib import Path
from tempfile import TemporaryDirectory
from zipfile import ZipFile, ZIP_DEFLATED

root = Path(__file__).resolve().parent
base = root.parent / 'Cuebank-Offline-Windows-x64.zip'
version = json.loads((root/'package.json').read_text('utf8'))['version']
output = base.with_name(f'{base.stem}-{version}.zip')
prefix = 'Cuebank-Offline/'
plugin = 'payload/plugins/cuebank/'
old = '0.8.61-open.5.offline.2'
new = version+'.offline.1'

def offline_index(text):
    # Keep bundled Python and expert runtime resolution from the offline edition.
    for source, replacement in [
        ("scriptsPath:path.join(directory,'scripts')", "scriptsPath:path.join(directory,'scripts'),pythonPath:path.join(runtimeDir,'python','python.exe')"),
        ('createExpertModels({directory:', 'createExpertModels({installDir:expertDir,directory:'),
        ('createExpertRuntime({...options,', 'createExpertRuntime({...options,installDir:expertDir,')]:
        if text.count(source) != 1:
            raise ValueError('Review offline adapter: '+source)
        text = text.replace(source, replacement)
    return "import {expertDir,runtimeDir} from './core/offline.js';\n"+text

with ZipFile(base) as original, ZipFile(root/'downloads/Cuebank-DSH-Codex.zip') as build, TemporaryDirectory(dir=root) as tmp:
    checks = json.loads(original.read(prefix+'checksums.json'))
    changes = {plugin+name:build.read('plugins/cuebank/'+name) for name in [
        'src/client.js','src/assets/project-timeline.png','src/core/modes.js','src/core/mode-skill.js','src/core/reference-code.js',
        'src/core/archive.js','src/core/store.js','src/core/process-lock.js',
        'src/design/consultation.js','src/design/expert-loader.js',
        'src/design/expert-models.js','src/design/expert-runtime.js',
        'adapters/codex/server.mjs','adapters/codex/browser.js','README.md']}
    # Replace the whole seed tree, including the original mode's case library.
    seeds = [name for name in build.namelist() if name.startswith('plugins/cuebank/seed/')]
    if not seeds or not any(name.endswith('/连续运动与盲审.md') for name in seeds):
        raise ValueError('Rebuild the universal package first')
    changes[plugin+'src/index.js'] = offline_index(build.read('plugins/cuebank/src/index.js').decode()).encode()
    skill = plugin+'skills/cuebank-video-workflow/SKILL.md'
    start, end = '新数据目录内置', '## 2. 项目与时间轴'
    guide = original.read(prefix+skill).decode()
    current = build.read(skill.removeprefix('payload/')).decode()
    changes[skill] = (guide[:guide.index(start)] + current[current.index(start):current.index(end)] + guide[guide.index(end):]).encode()
    for name in ['setup.mjs', plugin+'package.json',plugin+'.codex-plugin/plugin.json',plugin+'src/core/offline.js','使用说明.txt']:
        data = original.read(prefix+name)
        if old.encode() not in data:
            raise ValueError('Unexpected baseline: '+name)
        changes[name] = data.replace(old.encode(),new.encode()).replace(b'0.8.61-open.5.offline.1',old.encode()) if name.endswith('offline.js') else data.replace(old.encode(),new.encode()).replace(b'0.8.61-open.5',version.encode())
    changes['使用说明.txt'] = changes['使用说明.txt'].replace('MV动画原创、音乐MV解析模式'.encode(),'MV动画原创（两位专家，含视频和原帧案例）、视频解析（含连续运动和盲审案例）'.encode())
    path = Path(tmp)/output.name
    with ZipFile(path,'w',ZIP_DEFLATED,compresslevel=2) as out:
        for item in original.namelist():
            name = item.removeprefix(prefix)
            if name == 'checksums.json': continue
            data = original.read(item)
            if name in checks and checks[name] != sha256(data).hexdigest(): raise ValueError('Invalid baseline: '+name)
            if name.startswith(plugin+'seed/'):
                checks.pop(name,None)
                continue
            if name not in changes: out.writestr(item,data)
        for item in seeds:
            name = 'payload/'+item
            data = build.read(item)
            out.writestr(prefix+name,data,compress_type=ZIP_DEFLATED if item.endswith(('.json','.py','.md','.html')) else 0)
            checks[name] = sha256(data).hexdigest()
        for name, data in changes.items():
            out.writestr(prefix+name,data)
            if name.startswith('payload/'): checks[name]=sha256(data).hexdigest()
        out.writestr(prefix+'checksums.json',json.dumps(checks,ensure_ascii=False,indent=2).encode())
    with ZipFile(path) as checked:
        for name, digest in json.loads(checked.read(prefix+'checksums.json')).items():
            if sha256(checked.read(prefix+name)).hexdigest()!=digest: raise ValueError(name)
        if checked.testzip(): raise ValueError('Invalid output ZIP')
    path.replace(output)
    print(new,output,len(checks),'checks passed')
