import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import path from 'node:path';
import { tmpdir } from 'node:os';
import test from 'node:test';
import { importArchive } from '../src/core/archive.js';
import { CuebankModes } from '../src/core/modes.js';

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(tmpdir(), 'cue-code-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const modes = new CuebankModes(path.join(root, 'data'), { seedPath: null });
  const source = path.join(root, '粒子引擎');
  await fs.mkdir(path.join(source, 'src'), { recursive: true });
  const file = path.join(source, 'src', 'main.js');
  await fs.writeFile(file, 'original');
  return { modes, source, root, file };
}
const base = { title: '测试', skillText: '制作' };
const code = sourcePath => ({ sourcePath, description: '镜头过渡' });

test('folder and file snapshots are independent, survive restart, and rebase on ZIP import', async t => {
  const { modes, source, root, file } = await fixture(t);
  for (const name of ['.env.local', '.npmrc', 'private.key', 'credentials.json']) await fs.writeFile(path.join(source, name), 'omit');
  await fs.mkdir(path.join(source, 'node_modules'));
  const enginePath = path.join(root, 'legacy.js');
  const created = await modes.create({ ...base, enginePath, referenceCodes: [code(source), code(file)] });
  const [folder, single] = created.referenceCodes;
  assert.equal(folder.type, 'directory');
  assert.equal(folder.skippedCount, 5);
  assert.deepEqual(folder.files, ['src/main.js']);
  assert.deepEqual(single.files, ['main.js']);
  assert.equal(single.bytes, 8);
  assert.deepEqual(await fs.readdir(folder.path), ['src']);
  await fs.rm(source, { recursive: true });
  assert.deepEqual(await new CuebankModes(modes.root, { seedPath: null }).read(created.id), created);
  assert.equal((await modes.update(created.id, { title: '改名' })).enginePath, enginePath);
  const changed = await modes.update(created.id, { referenceCodes: [{ id: folder.id, description: '修改描述' }, single] });
  assert.equal(changed.referenceCodes[0].path, folder.path);
  const zip = await modes.exportArchive(created.id);
  t.after(zip.cleanup);
  const unpacked = await importArchive(zip.path);
  t.after(unpacked.cleanup);
  const json = JSON.parse(await fs.readFile(path.join(unpacked.directory, 'mode-content.json')));
  assert.ok(!JSON.stringify(json.referenceCodes).includes('sourcePath'));
  assert.ok(!JSON.stringify(json.referenceCodes).includes('path'));
  const imported = await modes.importDirectory(unpacked.directory);
  assert.notEqual(imported.id, created.id);
  assert.equal(imported.enginePath, enginePath);
  assert.equal(imported.referenceCodes[0].description, '修改描述');
  assert.notEqual(imported.referenceCodes[0].path, folder.path);
  assert.equal(await fs.readFile(path.join(imported.referenceCodes[0].path, 'src/main.js'), 'utf8'), 'original');
  assert.deepEqual(await modes.read(imported.id), imported);
});

test('replace and delete are isolated, rollback discards staged versions on error', async t => {
  const { modes, source, file } = await fixture(t);
  const original = await modes.create({ ...base, referenceCodes: [code(file)] });
  const [{ id, path: previous }] = original.referenceCodes;
  await fs.writeFile(file, 'new');
  await assert.rejects(modes.update(original.id, { title: '失败', referenceCodes: [{ id, ...code(source) }, code(path.join(source, 'missing'))] }));
  assert.deepEqual(await modes.read(original.id), original);
  const updated = await modes.update(original.id, { referenceCodes: [{ id, ...code(source) }] });
  assert.equal(updated.referenceCodes[0].id, id);
  assert.equal(await fs.readFile(path.join(updated.referenceCodes[0].path, 'src/main.js'), 'utf8'), 'new');
  await assert.rejects(fs.stat(previous), { code: 'ENOENT' });
  await modes.update(original.id, { referenceCodes: [] });
  assert.deepEqual(await fs.readdir(path.join(modes.modeDir(original.id), 'reference-code')), []);
  assert.equal(await fs.readFile(file, 'utf8'), 'new');
});

test('reject traversal, links, sensitive roots and recursive copies', async t => {
  const { modes, source, file, root } = await fixture(t);
  const link = path.join(source, 'junction');
  await fs.symlink(path.join(source, 'src'), link, 'junction');
  for (const item of ['relative.js', `${source}/../粒子引擎/src/main.js`, source, link, path.join(link, 'main.js'), path.join(root, '.env'), root]) {
    await assert.rejects(modes.create({ ...base, referenceCodes: [code(item)] }), /绝对路径|路径不安全|链接|存储目录/);
  }
  await fs.link(file, path.join(root, 'hard.js'));
  await assert.rejects(modes.create({ ...base, referenceCodes: [code(file)] }), /链接/);
  assert.deepEqual((await modes.list()).modes, []);
});

test('limits metadata, truncates only the returned file list, and rejects unknown IDs', async t => {
  const { modes, source, file } = await fixture(t);
  for (let n = 0; n < 200; n++) await fs.writeFile(path.join(source, `${n}.js`), 'x');
  const mode = await modes.create({ ...base, referenceCodes: [code(source)] });
  const [view] = mode.referenceCodes;
  assert.equal(view.fileCount, 201);
  assert.equal(view.files.length, 200);
  assert.equal(await fs.readFile(path.join(view.path, 'src', 'main.js'), 'utf8'), 'original');
  for (const referenceCodes of [[view, view], [{ ...view, id: '../x' }], [{ ...view, description: ' ' }],
    [{ ...view, description: 'a'.repeat(2001) }], Array(33).fill(code(file))]) {
    await assert.rejects(modes.update(mode.id, { referenceCodes }), /参考代码/);
  }
  assert.deepEqual(await modes.read(mode.id), mode);
});

test('mode ZIP rejects external paths, undeclared payloads and sensitive additions', async t => {
  const { modes, source } = await fixture(t);
  const created = await modes.create({ ...base, referenceCodes: [code(source)] });
  const zip = await modes.exportArchive(created.id);
  t.after(zip.cleanup);
  const unpacked = await importArchive(zip.path);
  t.after(unpacked.cleanup);
  const config = path.join(unpacked.directory, 'mode-content.json');
  const original = JSON.parse(await fs.readFile(config));
  for (const change of [{ name: '..' }, { version: '../../' }, { sourcePath: source }, { path: source }]) {
    const modified = structuredClone(original);
    Object.assign(modified.referenceCodes[0], change);
    await fs.writeFile(config, JSON.stringify(modified));
    await assert.rejects(modes.importDirectory(unpacked.directory), /清单/);
  }
  await fs.writeFile(config, JSON.stringify(original));
  const row = original.referenceCodes[0];
  await fs.writeFile(path.join(unpacked.directory, 'reference-code', row.version, row.name, '.env'), 'excluded');
  await assert.rejects(modes.importDirectory(unpacked.directory), /敏感/);
  await fs.writeFile(path.join(modes.modeDir(created.id), 'reference-code', 'extra'), 'excluded');
  await assert.rejects(modes.exportArchive(created.id), /未登记/);
  assert.equal((await modes.list()).modes.length, 1);
});
