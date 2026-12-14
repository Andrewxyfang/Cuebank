import assert from 'node:assert/strict';
import { cp, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { exportArchive, importArchive } from '../src/core/archive.js';
import { modeSkillViews } from '../src/core/mode-skill.js';
import { CuebankModes, presetFingerprint } from '../src/core/modes.js';

const analysis = '0ab6ac62-8898-4629-af90-2047a56f1e92';
const original = '8e08bcbb-fef4-489a-baa7-3fa23172d353';
const scripts = ['audit.py', 'blind.py', '连续运动与盲审.md'];

async function fixture(t) {
  const root = await mkdtemp(path.join(tmpdir(), 'cuebank-open-modes-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test('first use installs exactly two editable modes with full production and advisor injections', async t => {
  const root = await fixture(t);
  const modes = new CuebankModes(root);
  const [first, concurrent] = await Promise.all([modes.list(), new CuebankModes(root).list()]);
  assert.deepEqual(concurrent, first);
  assert.deepEqual(Object.fromEntries(first.modes.map(m => [m.id, m.title])), {
    [analysis]: '视频解析', [original]: 'MV动画原创',
  });
  assert.equal(first.defaultModeId, original);
  assert.equal((await modes.getDefault()).id, original);
  for (const id of [analysis, original]) {
    const mode = await modes.read(id);
    assert.equal(mode.builtIn, true);
    assert.deepEqual(mode.references, []);
    assert.equal(mode.enginePath, null);
    assert.deepEqual((await readdir(path.join(modes.modeDir(id), 'scripts'))).sort(), id === analysis ? scripts : ['01-故事弧线与歌词设计.md','02-段落故事设计.md','03-四轨制作与拆解.md','04-动画视觉表现案例.md','media','执行与验收.md']);
    const tracks = mode.tracks.map(row => row.name);
    assert.deepEqual(tracks, id === analysis ? ['素材', '画面', '动作', '段落'] : ['段落', '素材', '画面', '动作']);
    const instructions = id === analysis ? mode.skill : mode.skill + await readFile(path.join(modes.modeDir(id),'scripts','执行与验收.md'),'utf8');
    assert.ok(instructions.includes('includeTracks=["音频"]'));
    assert.ok(instructions.includes('beats[].id') && instructions.includes('lowEnergy[].id'));
    const standards = mode.reviewStandards.map(row => row.name);
    assert.equal(standards.length, id === analysis ? 8 : 12);
    assert.deepEqual(mode.productionInjection, { trackNames: tracks, standardNames: standards });
    const { productionSkill, advisorSkills } = modeSkillViews(mode);
    if (id === analysis) {
      assert.equal(standards[0], '因果与视点连续性');
      assert.match(productionSkill, /## Cuebank 审核标准\s+### 因果与视点连续性/);
      assert.match(mode.skill.split('## 纯文字记录')[0], /连续播放原片/);
      assert.match(mode.skill, /--story-only/);
    }
    for (const row of [...mode.tracks, ...mode.reviewStandards]) assert.ok(productionSkill.includes(row.description));
    assert.equal(mode.designAdvisors.length, id === analysis ? 0 : 2);
    for (const advisor of mode.designAdvisors) {
      assert.equal(advisor.modelOverride, null);
      assert.deepEqual(advisor.injectTrackNames, advisor.tracks);
      assert.ok(advisor.injectStandardNames.length >= 3);
      assert.ok(advisor.skill.length > 400 && advisor.skill.includes('FAIL'));
      const view = advisorSkills[advisor.id];
      assert.ok(view.startsWith(advisor.skill));
      for (const row of mode.tracks) assert.equal(view.includes(row.description), advisor.injectTrackNames.includes(row.name));
      for (const row of mode.reviewStandards) assert.equal(view.includes(row.description), advisor.injectStandardNames.includes(row.name));
    }
  }
});

test('restarts preserve edits, manual defaults, explicit clearing and deletions even after trash cleanup', async t => {
  const root = await fixture(t);
  const modes = new CuebankModes(root);
  const updated = await modes.update(analysis, { title: '我的解析', skillText: '# 新稿' });
  await modes.setDefault(analysis);
  const reopened = new CuebankModes(root);
  assert.deepEqual(await reopened.getDefault(), updated);
  await reopened.setDefault(null);
  assert.equal(await new CuebankModes(root).getDefault(), null);
  await reopened.setDefault(original);
  await reopened.delete(original);
  await rm(reopened.trashRoot, { recursive: true });
  const remaining = new CuebankModes(root);
  assert.equal(await remaining.getDefault(), null);
  assert.deepEqual((await remaining.list()).modes.map(row => row.id), [analysis]);
  await remaining.delete(analysis);
  assert.deepEqual(await new CuebankModes(root).list(), { defaultModeId: null, modes: [] });
});

test('upgrade only unedited built-ins, inherit bindings by ID, preserve scripts, defaults and backups', async t => {
  const root = await fixture(t);
  const seedPath = path.join(root, 'seed');
  const modes = new CuebankModes(root, {seedPath});
  const advisors = JSON.parse(await readFile(new URL('../seed/'+original+'/config.json',import.meta.url))).designAdvisors;
  const json = (file,value) => writeFile(file, JSON.stringify(value));
  const manifest = { defaultModeId: original, modes: [] };
  for (const id of [original,analysis]) {
    const dir = path.join(seedPath,id);
    await mkdir(path.join(dir,'scripts'),{recursive:true});
    const cfg = JSON.parse(await readFile(new URL('../seed/'+id+'/config.json',import.meta.url)));
    if (id===original) cfg.designAdvisors = [...advisors].reverse();
    await json(path.join(dir,'config.json'),cfg);
    await writeFile(path.join(dir,'SKILL.md'),'old');
    await writeFile(path.join(dir,'scripts','audit.py'),'# old\r\n');
    manifest.modes.push({id,title:'old '+id});
  }
  await json(path.join(seedPath,'modes.json'),manifest);
  await modes.setDefault(analysis);
  const old = await modes.read(original);
  const binding = {provider:'local',model:'test-model'};
  old.designAdvisors[0].modelOverride = binding;
  await modes.update(original,{designAdvisors:old.designAdvisors});
  for (const row of manifest.modes) {
    row.upgradeFrom = presetFingerprint(row.title,await modes.read(row.id),{'audit.py':'# old\n'});
    row.title='new '+row.id;
    const dir = path.join(seedPath,row.id);
    await writeFile(path.join(dir,'SKILL.md'),'new');
    await writeFile(path.join(dir,'scripts','audit.py'),'# new');
    if (row.id===original) {
      const cfg=JSON.parse(await readFile(path.join(dir,'config.json')));
      await json(path.join(dir,'config.json'),{...cfg,designAdvisors:advisors});
    }
  }
  await json(path.join(seedPath,'modes.json'),manifest);
  const custom = path.join(modes.modeDir(analysis),'scripts','audit.py');
  await writeFile(custom,'# edited');
  // Simulate termination between moving the old directory and publishing the new one.
  await rename(modes.modeDir(original),path.join(modes.modesRoot,'.upgrading-'+original));
  const first = new CuebankModes(root,{seedPath}), second = new CuebankModes(root,{seedPath});
  const [a,b] = await Promise.all([first.read(original), second.read(original)]);
  assert.deepEqual(a,b);
  assert.equal(a.skill,'new');
  assert.equal(a.createdAt,old.createdAt);
  assert.equal(a.designAdvisors[0].modelOverride,null);
  assert.deepEqual(a.designAdvisors[1].modelOverride,binding);
  assert.equal(await readFile(path.join(modes.modeDir(original),'scripts','audit.py'),'utf8'),'# new');
  assert.equal((await first.getDefault()).id,analysis);
  assert.equal((await first.read(analysis)).skill,'old');
  assert.equal(await readFile(custom,'utf8'),'# edited');
  const backups=(await readdir(modes.modesRoot)).filter(name=>name.startsWith('.backup-'));
  assert.equal(backups.length,1);
  assert.equal(await readFile(path.join(modes.modesRoot,backups[0],'SKILL.md'),'utf8'),'old');
});

test('disabled seeding leaves a blank store; enabling later never replaces a user default', async t => {
  const root = await fixture(t);
  const blank = new CuebankModes(root, { seedPath: null });
  assert.deepEqual(await blank.list(), { defaultModeId: null, modes: [] });
  const created = await blank.create({ title: '新模式', skillText: '# 制作' });
  await blank.setDefault(created.id);
  const enabled = new CuebankModes(root);
  assert.equal((await enabled.list()).modes.length, 3);
  assert.deepEqual(await enabled.getDefault(), created);
});

test('an interrupted first use resumes missing modes without replacing saved edits', async t => {
  const root = await fixture(t);
  const seedPath = path.join(root, 'partial');
  await cp(new URL('../seed/', import.meta.url), seedPath, {
    recursive: true, filter: source => path.basename(source) !== original,
  });
  await assert.rejects(new CuebankModes(root, { seedPath }).list(), { status: 404 });
  const offline = new CuebankModes(root, { seedPath: null });
  const edited = await offline.update(analysis, { skillText: '# 保留' });
  const resumed = new CuebankModes(root);
  assert.equal((await resumed.getDefault()).id, original);
  assert.deepEqual(await resumed.read(analysis), edited);
});

test('ZIP round-trip preserves the edited mode, advisors and analysis scripts without the seed directory', async t => {
  const root = await fixture(t);
  const source = new CuebankModes(root);
  const destination = new CuebankModes(path.join(root, 'imported'), { seedPath: null });
  for (const id of [analysis, original]) {
    const edited = await source.update(id, { title: '导出版本', skillText: '# 更新后的正文' });
    const zip = await exportArchive(source.modeDir(id), { tempRoot: root });
    try {
      const unpacked = await importArchive(zip.path, { tempRoot: root });
      try {
        await destination.importDirectory(unpacked.directory);
      } finally { await unpacked.cleanup(); }
    } finally { await zip.cleanup(); }
    assert.deepEqual(await destination.read(id), edited);
    if (id === analysis) {
      for (const name of scripts) {
        const bytes = modes => readFile(path.join(modes.modeDir(id), 'scripts', name));
        assert.deepEqual(await bytes(destination), await bytes(source));
      }
    }
  }
});
