import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { CuebankError } from './store.js';

const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const folder = 'reference-code';
const ignored = /^(?:node_modules|\.git|\.hg|\.svn|\.cache|__pycache__|\.venv|\.pytest_cache|\.next|\.nuxt|\.turbo|\.DS_Store|Thumbs\.db)$/i;
const privateName = /^(?:\.env(?:\..*)?|\.ssh|\.aws|\.gnupg|\.azure|\.kube|\.docker|\.npmrc|\.netrc|_netrc|\.pypirc|\.git-credentials|\.gitconfig|\.config|\.yarnrc(?:\.yml)?|id_(?:rsa|dsa|ecdsa|ed25519)(?:\..*)?|.*\.(?:pem|key|p12|pfx|jks|keystore|kdbx|ppk|der)|(?:.*[._-])?(?:credentials?|secrets?|tokens?|passwords?|service[-_]?account|private[-_]?key|api[-_]?key)(?:[._-].*)?)$/i;
const excluded = name => ignored.test(name) || privateName.test(name);
const safeName = name => typeof name === 'string' && name.length && Buffer.byteLength(name) <= 255 &&
  !/[<>:"/\\|?*\x00-\x1f\x7f-\x9f]|[. ]$/u.test(name) &&
  !/^(?:con|prn|aux|nul|clock\$|conin\$|conout\$|com[0-9¹²³]|lpt[0-9¹²³])$/i.test(name.split('.')[0].trimEnd());

function fail(message, status = 400) { throw new CuebankError(message, status); }
function rows(value) {
  if (!Array.isArray(value) || value.length > 32) fail('参考代码最多 32 条');
  return value;
}
function description(value) {
  if (typeof value !== 'string' || !value.trim() || value.length > 2000) fail('参考代码描述须为 1–2000 字符');
  return value.trim();
}

// Only relative, validated identities are persisted. Never resolve an input path from a ZIP.
export function codeManifest(value = []) {
  const ids = new Set(), versions = new Set();
  return rows(value).map(row => {
    const { id, version, name, type, skippedCount } = row ?? {};
    if (typeof id !== 'string' || !uuid.test(id) || ids.has(id) ||
        typeof version !== 'string' || !uuid.test(version) || versions.has(version) ||
        !safeName(name) || excluded(name) || !['file', 'directory'].includes(type) ||
        !Number.isSafeInteger(skippedCount) || skippedCount < 0 ||
        'sourcePath' in row || 'path' in row) fail('参考代码清单无效', 409);
    ids.add(id); versions.add(version);
    return { id, version, name, type, description: description(row.description), skippedCount };
  });
}

async function inspect(file) {
  const info = await fs.lstat(file).catch(error => {
    if (error.code === 'ENOENT') fail('找不到参考代码文件或目录', 404);
    throw error;
  });
  if ((!info.isDirectory() && !(info.isFile() && info.nlink === 1)) || path.relative(file, await fs.realpath(file))) {
    fail('参考代码不支持符号链接、硬链接或特殊文件', 409);
  }
  return info;
}
async function directory(file) {
  if (!(await inspect(file)).isDirectory()) fail('参考代码目录无效', 409);
}
async function localSource(raw, storage) {
  if (typeof raw !== 'string' || raw.length > 4096 || !path.isAbsolute(raw) || /^[\\/]{2}/.test(raw) ||
      (process.platform === 'win32' && !/^[a-z]:[\\/][^:]*$/i.test(raw))) fail('参考代码须提供本机绝对路径');
  const root = path.parse(raw).root;
  const parts = raw.slice(root.length).split(path.sep === '/' ? /\// : /[\\/]/).filter(Boolean);
  if (!parts.length || parts.some(name => !safeName(name) || excluded(name))) fail('参考代码路径不安全或包含敏感文件');
  const source = path.resolve(raw);
  const relative = path.relative(source, storage);
  if (!relative || (!path.isAbsolute(relative) && relative.split(path.sep)[0] !== '..')) fail('参考代码来源不能包含模式存储目录');
  let parent = root;
  for (const part of parts.slice(0, -1)) {
    parent = path.join(parent, part);
    if (!(await fs.lstat(parent)).isDirectory()) fail('参考代码路径不能包含符号链接', 409);
  }
  return source;
}

async function copyRegular(source, target, expected) {
  const handle = await fs.open(source, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const actual = await handle.stat();
    if (!actual.isFile() || actual.nlink !== 1 || actual.dev !== expected.dev || actual.ino !== expected.ino ||
        actual.size !== expected.size || path.relative(source, await fs.realpath(source))) fail('复制时参考代码发生变化', 409);
    const data = Buffer.alloc(actual.size);
    for (let offset = 0; offset < data.length;) {
      const { bytesRead } = await handle.read(data, offset, data.length - offset, offset);
      if (!bytesRead) fail('复制时参考代码发生变化', 409);
      offset += bytesRead;
    }
    const after = await handle.stat();
    if (after.size !== actual.size || after.mtimeMs !== actual.mtimeMs) fail('复制时参考代码发生变化', 409);
    await fs.writeFile(target, data, { flag: 'wx', mode: 0o600 });
  } finally { await handle.close(); }
}

// The same walker validates imported snapshots and creates local ones. Only local input
// may contain ignored files; imported snapshots must already be clean and self-contained.
async function walk(source, target, budget) {
  const files = [];
  let bytes = 0, fileCount = 0, skippedCount = 0;
  async function visit(file, dest, parts) {
    if (++budget.entries > 4000 || parts.length > 28 || Buffer.byteLength(parts.join('/')) > 700) {
      fail('参考代码文件数量或路径超限', 413);
    }
    const stat = await inspect(file);
    if (stat.isFile()) {
      budget.bytes += stat.size;
      if (stat.size > 32_000_000 || budget.bytes > 200_000_000) fail('参考代码单文件限 32 MB，合计限 200 MB', 413);
      if (dest) await copyRegular(file, dest, stat);
      bytes += stat.size; fileCount++;
      if (files.length < 200) files.push(parts.join('/') || path.basename(file));
      return 'file';
    }
    if (dest) await fs.mkdir(dest);
    const seen = new Set();
    for (const child of (await fs.readdir(file)).sort()) {
      const key = child.toUpperCase().normalize('NFC');
      if (!safeName(child) || seen.has(key)) fail('参考代码含有无法安全移植的名称');
      seen.add(key);
      if (excluded(child)) {
        if (!dest) fail('参考代码副本含敏感文件或被排除的目录', 409);
        skippedCount++;
        continue;
      }
      await visit(path.join(file, child), dest && path.join(dest, child), [...parts, child]);
    }
    return 'directory';
  }
  const type = await visit(source, target, []);
  if (!fileCount) fail('参考代码目录没有可保存的文件');
  return { type, files, fileCount, bytes, skippedCount };
}

export async function codeViews(directoryPath, manifest, published = directoryPath, strict = false) {
  const root = path.join(directoryPath, folder);
  if (!manifest.length && !strict) return [];
  try { await directory(root); } catch (error) {
    if (error.status === 404 && !manifest.length) return [];
    throw error;
  }
  if (strict) {
    const children = await fs.readdir(root);
    if (children.length !== manifest.length || children.some(id => !manifest.some(v => v.version === id))) fail('存在未登记的参考代码', 409);
  }
  const budget = { entries: 0, bytes: 0 }, result = [];
  for (const { version, ...row } of manifest) {
    const parent = path.join(root, version);
    await directory(parent);
    const children = await fs.readdir(parent);
    if (children.length !== 1 || children[0] !== row.name) fail('参考代码与清单不一致', 409);
    const data = await walk(path.join(parent, row.name), null, budget);
    if (data.type !== row.type) fail('参考代码类型不一致', 409);
    result.push({ ...data, ...row, path: path.join(published, folder, version, row.name) });
  }
  return result;
}

// Write immutable versions first. The mode-content.json rename commits both the form
// and its code references. On failure only remove versions we allocated ourselves.
export async function saveCodes(dir, previous, input, commit) {
  if (input === undefined) return commit(previous);
  const root = path.join(dir, folder);
  const added = [], next = [], used = new Set(), budget = { entries: 0, bytes: 0 };
  let result;
  try {
    for (const row of rows(input)) {
      const desc = description(row?.description);
      const old = previous.find(item => item.id === row.id);
      if (row.id !== undefined && (!old || used.has(row.id))) fail('参考代码 ID 无效或重复');
      const id = old?.id ?? randomUUID();
      used.add(id);
      if (old && row.sourcePath === undefined) {
        next.push({ ...old, description: desc });
        continue;
      }
      const source = await localSource(row.sourcePath, dir);
      const name = path.basename(source), version = randomUUID();
      await fs.mkdir(root, { recursive: true });
      await directory(root);
      const destination = path.join(root, version);
      await fs.mkdir(destination);
      added.push(destination);
      const { type, skippedCount } = await walk(source, path.join(destination, name), budget);
      next.push({ id, version, name, type, skippedCount, description: desc });
    }
    if (previous.length) await directory(root);
    result = await commit(next);
  } finally {
    if (!result && added.length) {
      await directory(root);
      for (const file of added) await fs.rm(file, { recursive: true, force: true });
    }
  }
  for (const old of previous) {
    if (next.some(row => row.version === old.version)) continue;
    await directory(root);
    await fs.rm(path.join(root, old.version), { recursive: true, force: true, maxRetries: 3 });
  }
  return result;
}
