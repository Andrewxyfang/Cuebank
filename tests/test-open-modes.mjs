import assert from 'node:assert/strict';
import { cp, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { exportArchive, importArchive } from '../src/core/archive.js';
import { modeSkillViews } from '../src/core/mode-skill.js';
import { CuebankModes } from '../src/core/modes.js';

const analysis = '0ab6ac62-8898-4629-af90-2047a56f1e92';
const original = '8e08bcbb-fef4-489a-baa7-3fa23172d353';
const scripts = ['audit.py', 'blind.py'];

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
    [analysis]: '音乐MV解析模式', [original]: 'MV动画原创',
  });
  assert.equal(first.defaultModeId, original);
  assert.equal((await modes.getDefault()).id, original);
  for (const id of [analysis, original]) {
    const mode = await modes.read(id);
    assert.equal(mode.builtIn, true);
    assert.deepEqual(mode.references, []);
    assert.equal(mode.enginePath, null);
    assert.deepEqual((await readdir(path.join(modes.modeDir(id), 'scripts'))).sort(), id === analysis ? scripts : []);
    const tracks = mode.tracks.map(row => row.name);
    assert.deepEqual(tracks, id === analysis ? ['素材', '画面', '动作', '段落'] : ['段落', '素材', '画面', '动作']);
    assert.ok(mode.skill.includes('includeTracks=["音频"]'));
    assert.ok(mode.skill.includes('beats[].id') && mode.skill.includes('lowEnergy[].id'));
    const standards = mode.reviewStandards.map(row => row.name);
    assert.equal(standards.length, id === analysis ? 7 : 12);
    assert.deepEqual(mode.productionInjection, { trackNames: tracks, standardNames: standards });
    const { productionSkill, advisorSkills } = modeSkillViews(mode);
    for (const row of [...mode.tracks, ...mode.reviewStandards]) assert.ok(productionSkill.includes(row.description));
    assert.equal(mode.designAdvisors.length, id === analysis ? 0 : 6);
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
