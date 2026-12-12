import { constants, createWriteStream } from 'node:fs';
import { lstat, mkdir, mkdtemp, open, opendir, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough, Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { TextDecoder } from 'node:util';
import * as zlib from 'node:zlib';

export const ARCHIVE_LIMITS = Object.freeze({ bytes: 500_000_000, entries: 5_000 });
const MAX_NAME_BYTES = 1024;
const MAX_DEPTH = 32;
const CHUNK_BYTES = 64 * 1024;
const LOCAL = 0x04034b50;
const CENTRAL = 0x02014b50;
const END = 0x06054b50;
const DESCRIPTOR = 0x08074b50;
const UTF8 = 0x800;
const STREAMED = 0x08;
const STORE = 0;
const DEFLATE = 8;
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function invalid(message) {
  throw Object.assign(new Error(message), { code: 'INVALID_ARCHIVE' });
}

function limit(message) {
  throw Object.assign(new Error(message), { code: 'ARCHIVE_LIMIT' });
}

function checkBytes(bytes) {
  if (bytes > ARCHIVE_LIMITS.bytes) limit('Cuebank archive exceeds the 500 MB size limit.');
}

// Node >=22.2 has native CRC32. Keep the same streaming contract on older hosts.
const crcTable = zlib.crc32 ? null : Uint32Array.from({ length: 256 }, (_, value) => {
  for (let bit = 0; bit < 8; bit++) value = (value >>> 1) ^ (value & 1 ? 0xedb88320 : 0);
  return value >>> 0;
});

function crc32(bytes, previous = 0) {
  if (zlib.crc32) return zlib.crc32(bytes, previous);
  let crc = previous ^ -1;
  for (const byte of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ byte) & 255];
  return (crc ^ -1) >>> 0;
}

const unsafeCharacters = /[<>:"\\|?*\x00-\x1f\x7f-\x9f]/u;
const deviceName = /^(?:CON|PRN|AUX|NUL|CLOCK\$|CONIN\$|CONOUT\$|COM[0-9¹²³]|LPT[0-9¹²³])$/iu;

function safeParts(name, isDir) {
  if (Buffer.byteLength(name) > MAX_NAME_BYTES) limit('Cuebank archive path is too long.');
  const parts = (isDir ? name.slice(0, -1) : name).split('/');
  if (parts.length > MAX_DEPTH) limit('Cuebank archive has too many nested directories.');
  for (const part of parts) {
    if (!part || unsafeCharacters.test(part) || /[ .]$/u.test(part) ||
        deviceName.test(part.split('.')[0].trimEnd())) {
      invalid('Cuebank archive contains an unsafe path.');
    }
    if (Buffer.byteLength(part) > 255) limit('Cuebank archive path component is too long.');
  }
  return parts;
}

// Track directories synthesized by entry paths as well as explicit entries. Require a single
// spelling for each path even on filesystems where uppercase/normalization aliases are distinct.
function register(tree, parts, isDir) {
  let spelling = '';
  let key = '';
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    spelling += `/${part}`;
    key += `/${part.toUpperCase().normalize('NFC')}`;
    const explicit = i === parts.length - 1;
    const directory = !explicit || isDir;
    const previous = tree.get(key);
    if (previous) {
      if (previous.name !== spelling.slice(1) || previous.directory !== directory ||
          (explicit && previous.explicit)) invalid('Cuebank archive contains conflicting paths.');
      if (explicit) previous.explicit = true;
    } else {
      tree.set(key, { name: spelling.slice(1), directory, explicit });
      if (tree.size > ARCHIVE_LIMITS.entries) limit('Cuebank archive contains too many entries.');
    }
  }
}

async function staging(tempRoot, task) {
  // tempRoot is caller-controlled, trusted storage. No user-supplied ZIP path is used here.
  const stage = await mkdtemp(path.join(await realpath(tempRoot ?? tmpdir()), 'cuebank-zip-'));
  const cleanup = () => rm(stage, { recursive: true, force: true, maxRetries: 3 });
  try {
    return { ...await task(stage), cleanup };
  } catch (error) {
    try { await cleanup(); } catch (cleanupError) { error.cleanupError = cleanupError; }
    throw error;
  }
}

async function inspectRegular(file) {
  const info = await lstat(file);
  if (!info.isFile() || info.nlink !== 1) invalid('Cuebank archives require regular files without links.');
  return info;
}

async function openRegular(file, expected, action) {
  const handle = await open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  try {
    const actual = await handle.stat();
    if (!actual.isFile() || actual.nlink !== 1 || actual.ino !== expected.ino || actual.dev !== expected.dev) {
      invalid('Cuebank archive input changed while it was being opened.');
    }
    return await action(handle, actual);
  } finally {
    await handle.close();
  }
}

async function* fileChunks(handle, start, bytes, signal) {
  for (let used = 0; used < bytes;) {
    signal?.throwIfAborted();
    const chunk = Buffer.allocUnsafe(Math.min(CHUNK_BYTES, bytes - used));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, start + used);
    if (!bytesRead) invalid('Cuebank archive input ended early.');
    used += bytesRead;
    yield chunk.subarray(0, bytesRead);
  }
}

function localRecord(name, flags, method) {
  const header = Buffer.alloc(30 + name.length);
  header.writeUInt32LE(LOCAL);
  header.writeUInt16LE(20, 4);
  header.writeUInt16LE(flags, 6);
  header.writeUInt16LE(method, 8);
  header.writeUInt16LE(33, 12); // 1980-01-01, the first representable DOS date
  header.writeUInt16LE(name.length, 26);
  name.copy(header, 30);
  return header;
}

function centralRecord({ name, directory, offset, flags, method, crc, packed, size }) {
  const header = Buffer.alloc(46 + name.length);
  header.writeUInt32LE(CENTRAL);
  header.writeUInt16LE(0x314, 4); // creator OS Unix, ZIP 2.0
  header.writeUInt16LE(20, 6);
  header.writeUInt16LE(flags, 8);
  header.writeUInt16LE(method, 10);
  header.writeUInt16LE(33, 14);
  header.writeUInt32LE(crc, 16);
  header.writeUInt32LE(packed, 20);
  header.writeUInt32LE(size, 24);
  header.writeUInt16LE(name.length, 28);
  header.writeUInt32LE(directory ? 0x41ed0010 : 0x81a40000, 38);
  header.writeUInt32LE(offset, 42);
  name.copy(header, 46);
  return header;
}

/** Build a complete ZIP in private staging. Stream `path` and call `cleanup()` in finally. */
export async function exportArchive(sourceDir, { tempRoot, signal } = {}) {
  signal?.throwIfAborted();
  sourceDir = path.resolve(sourceDir);
  if (!(await lstat(sourceDir)).isDirectory()) invalid('Cuebank archive source must be a directory.');
  const root = await realpath(sourceDir);
  const resolvedTemp = await realpath(tempRoot ?? tmpdir());
  const relativeTemp = path.relative(root, resolvedTemp);
  if (!relativeTemp || (!path.isAbsolute(relativeTemp) && relativeTemp.split(path.sep)[0] !== '..')) {
    invalid('Cuebank archive staging must be outside the source directory.');
  }

  return staging(resolvedTemp, async (stage) => {
    const zip = path.join(stage, 'archive.zip');
    const handle = await open(zip, 'wx', 0o600);
    let position = 0;
    let expanded = 0;
    const index = [];
    const tree = new Map();

    async function write(bytes) {
      signal?.throwIfAborted();
      checkBytes(position + bytes.length);
      for (let used = 0; used < bytes.length;) {
        const { bytesWritten } = await handle.write(bytes, used, bytes.length - used, position);
        if (!bytesWritten) throw new Error('Cuebank archive write ended early.');
        position += bytesWritten;
        used += bytesWritten;
      }
    }

    async function walk(dir, parts) {
      // Recheck the resolved path before following a directory. On Windows lstat treats
      // directory junctions as symlinks, while realpath also catches redirected ancestors.
      if (!(await lstat(dir)).isDirectory() || await realpath(dir) !== dir) {
        invalid('Cuebank archive source contains a directory link.');
      }
      for await (const item of await opendir(dir, { encoding: 'buffer' })) {
        signal?.throwIfAborted();
        const name = decodeName(item.name);
        const entryParts = safeParts([...parts, name].join('/'), false);
        const source = path.join(dir, name);
        const info = await lstat(source);
        const directory = info.isDirectory();
        if ((!directory && (!info.isFile() || info.nlink !== 1)) || await realpath(source) !== source) {
          invalid('Cuebank archive source contains a link or special file.');
        }
        const entryName = entryParts.join('/') + (directory ? '/' : '');
        register(tree, safeParts(entryName, directory), directory);
        const nameBytes = Buffer.from(entryName);
        const size = directory ? 0 : info.size;
        expanded += size;
        checkBytes(expanded);
        // Stored entries avoid recompressing media. A descriptor holds the CRC computed
        // during the single streaming pass over each file.
        const offset = position;
        const flags = UTF8 | (directory ? 0 : STREAMED);
        await write(localRecord(nameBytes, flags, STORE));
        let crc = 0;
        if (!directory) {
          await openRegular(source, info, async (file, before) => {
            if (before.size !== size || await realpath(source) !== source) {
              invalid('Cuebank archive input changed while it was being opened.');
            }
            for await (const chunk of fileChunks(file, 0, size, signal)) {
              crc = crc32(chunk, crc);
              await write(chunk);
            }
            const after = await file.stat();
            if (after.size !== size || after.mtimeMs !== before.mtimeMs) {
              invalid('Cuebank archive input changed while it was being read.');
            }
          });
          const trailer = Buffer.alloc(16);
          trailer.writeUInt32LE(DESCRIPTOR);
          trailer.writeUInt32LE(crc, 4);
          trailer.writeUInt32LE(size, 8);
          trailer.writeUInt32LE(size, 12);
          await write(trailer);
        }
        index.push({ name: nameBytes, directory, offset, flags, method: STORE, crc, packed: size, size });
        if (directory) await walk(source, entryParts);
      }
    }

    try {
      await walk(root, []);
      if (!index.length) invalid('Cuebank archive source is empty.');
      const centralOffset = position;
      for (const entry of index) await write(centralRecord(entry));
      const end = Buffer.alloc(22);
      end.writeUInt32LE(END);
      end.writeUInt16LE(index.length, 8);
      end.writeUInt16LE(index.length, 10);
      end.writeUInt32LE(position - centralOffset, 12);
      end.writeUInt32LE(centralOffset, 16);
      await write(end);
      return { path: zip, size: position };
    } finally {
      await handle.close();
    }
  });
}

function decodeName(bytes) {
  try {
    return decoder.decode(bytes);
  } catch {
    invalid('Cuebank archive filename is not valid UTF-8.');
  }
}

async function readAt(handle, offset, length, end) {
  if (offset < 0 || offset + length > end) invalid('Cuebank archive has an invalid entry boundary.');
  const bytes = Buffer.allocUnsafe(length);
  for (let used = 0; used < length;) {
    const { bytesRead } = await handle.read(bytes, used, length - used, offset + used);
    if (!bytesRead) invalid('Cuebank archive input ended early.');
    used += bytesRead;
  }
  return bytes;
}

async function readEnd(handle, size) {
  const tailStart = Math.max(0, size - 22 - 0xffff);
  const tail = await readAt(handle, tailStart, size - tailStart, size);
  for (let i = tail.length - 22; i >= 0; i--) {
    if (tail.readUInt32LE(i) !== END || i + 22 + tail.readUInt16LE(i + 20) !== tail.length) continue;
    const count = tail.readUInt16LE(i + 10);
    const length = tail.readUInt32LE(i + 12);
    const start = tail.readUInt32LE(i + 16);
    const end = tailStart + i;
    if (tail.readUInt32LE(i + 4) || tail.readUInt16LE(i + 8) !== count ||
        !count || start + length !== end || length < 46 * count) {
      invalid('Cuebank archive has an invalid or unsupported ZIP directory.');
    }
    if (count > ARCHIVE_LIMITS.entries) limit('Cuebank archive contains too many entries.');
    return { count, start, end };
  }
  invalid('Cuebank archive is missing a ZIP directory.');
}

async function readIndex(handle, archiveSize, signal) {
  const { count, start, end } = await readEnd(handle, archiveSize);
  const tree = new Map();
  const entries = [];
  let cursor = start;
  let expanded = 0;
  for (let i = 0; i < count; i++) {
    signal?.throwIfAborted();
    const header = await readAt(handle, cursor, 46, end);
    if (header.readUInt32LE() !== CENTRAL || header.readUInt16LE(34)) {
      invalid('Cuebank archive has an invalid ZIP directory entry.');
    }
    const flags = header.readUInt16LE(8);
    const method = header.readUInt16LE(10);
    const allowed = UTF8 | STREAMED | (method === DEFLATE ? 6 : 0);
    if ((flags & ~allowed) || (method !== STORE && method !== DEFLATE)) {
      invalid('Cuebank archive uses unsupported ZIP encryption or compression.');
    }
    const crc = header.readUInt32LE(16);
    const packed = header.readUInt32LE(20);
    const size = header.readUInt32LE(24);
    const nameLength = header.readUInt16LE(28);
    if (nameLength > MAX_NAME_BYTES) limit('Cuebank archive path is too long.');
    const rawName = await readAt(handle, cursor + 46, nameLength, end);
    const name = decodeName(rawName);
    const directory = name.endsWith('/');
    const attributes = header.readUInt32LE(38);
    const fileType = attributes >>> 28;
    // Reject Unix symlinks/special files and DOS volume/reparse entries. Directory type is
    // inferred from the validated slash, and any explicit type must agree with it.
    if ((fileType && fileType !== (directory ? 4 : 8)) || (attributes & 0x408) ||
        (!directory && (attributes & 0x10))) invalid('Cuebank archive contains a link or special file.');
    if ((method === STORE && packed !== size) || (directory && (size || crc))) {
      invalid('Cuebank archive contains an invalid ZIP entry size.');
    }
    expanded += size;
    checkBytes(expanded);
    const parts = safeParts(name, directory);
    register(tree, parts, directory);
    entries.push({ rawName, parts, directory, flags, method, crc, packed, size, offset: header.readUInt32LE(42) });
    cursor += 46 + nameLength + header.readUInt16LE(30) + header.readUInt16LE(32);
  }
  if (cursor !== end) invalid('Cuebank archive has an invalid ZIP directory length.');
  entries.sort((a, b) => a.offset - b.offset);
  cursor = 0;
  for (let i = 0; i < entries.length; i++) {
    signal?.throwIfAborted();
    const entry = entries[i];
    const next = entries[i + 1]?.offset ?? start;
    if (entry.offset !== cursor || next > start) invalid('Cuebank archive has overlapping or missing ZIP entries.');
    await verifyLocal(handle, entry, next);
    cursor = next;
  }
  return { entries, tree };
}

async function verifyLocal(handle, entry, next) {
  const { offset, flags, method, rawName, crc, packed, size } = entry;
  const header = await readAt(handle, offset, 30, next);
  if (header.readUInt32LE() !== LOCAL || header.readUInt16LE(6) !== flags ||
      header.readUInt16LE(8) !== method || header.readUInt16LE(26) !== rawName.length ||
      !(await readAt(handle, offset + 30, rawName.length, next)).equals(rawName)) {
    invalid('Cuebank archive ZIP headers disagree.');
  }
  const localFields = [header.readUInt32LE(14), header.readUInt32LE(18), header.readUInt32LE(22)];
  const fields = [crc, packed, size];
  const streamed = Boolean(flags & STREAMED);
  if (!fields.every((value, i) => localFields[i] === value || (streamed && localFields[i] === 0))) {
    invalid('Cuebank archive ZIP metadata disagrees.');
  }
  entry.data = offset + 30 + rawName.length + header.readUInt16LE(28);
  const tail = next - entry.data - packed;
  if (!streamed && tail === 0) return;
  if (streamed && (tail === 12 || tail === 16)) {
    const descriptor = await readAt(handle, next - tail, tail, next);
    const skip = tail - 12;
    if ((!skip || descriptor.readUInt32LE() === DESCRIPTOR) &&
        fields.every((value, i) => descriptor.readUInt32LE(skip + 4 * i) === value)) return;
  }
  invalid('Cuebank archive contains an invalid ZIP entry length or data descriptor.');
}

async function extractEntry(handle, entry, destination, signal) {
  let expanded = 0;
  let crc = 0;
  const bytes = Readable.from(fileChunks(handle, entry.data, entry.packed, signal), { objectMode: false });
  const inflate = entry.method === DEFLATE ? zlib.createInflateRaw() : null;
  async function* verify(chunks) {
    for await (const chunk of chunks) {
      expanded += chunk.length;
      if (expanded > entry.size) limit('Cuebank archive expands beyond its declared file size.');
      crc = crc32(chunk, crc);
      yield chunk;
    }
    if (expanded !== entry.size || crc !== entry.crc || (inflate && inflate.bytesWritten !== entry.packed)) {
      invalid('Cuebank archive file size or checksum does not match.');
    }
  }
  try {
    const destinationStream = entry.directory
      ? async function discard(chunks) { for await (const chunk of chunks) void chunk; }
      : createWriteStream(path.join(destination, ...entry.parts), { flags: 'wx', mode: 0o600 });
    await pipeline(bytes, ...(inflate ? [inflate] : []), verify, destinationStream, { signal });
  } catch (error) {
    if (error.code?.startsWith('Z_')) invalid('Cuebank archive contains corrupt compressed data.');
    throw error;
  }
}

async function stageArchive(source, target, signal) {
  let size = 0;
  const counter = new Transform({
    transform(chunk, encoding, callback) {
      try {
        size += chunk.length;
        checkBytes(size);
        callback(null, chunk);
      } catch (error) {
        callback(error);
      }
    },
  });
  const writeToStage = (input) => pipeline(input, counter,
    createWriteStream(target, { flags: 'wx', mode: 0o600 }), { signal });
  if (typeof source === 'string') {
    const info = await inspectRegular(source);
    checkBytes(info.size);
    await openRegular(source, info, async (handle, actual) => {
      checkBytes(actual.size);
      await writeToStage(fileChunks(handle, 0, actual.size, signal));
    });
  } else {
    // Keep the HTTP stream outside pipeline so a rejected upload can still get an HTTP
    // response. Stop consuming after the limit. The caller owns drain/close policy.
    const bridge = new PassThrough();
    function onError(error) { bridge.destroy(error); }
    function onClose() {
      if (!source.readableEnded) bridge.destroy(new Error('Cuebank archive upload ended early.'));
    }
    source.on('error', onError);
    source.on('close', onClose);
    try {
      const upload = writeToStage(bridge);
      if (source.errored) onError(source.errored);
      else if (source.destroyed && !source.readableEnded) onClose();
      else source.pipe(bridge);
      await upload;
    } finally {
      source.unpipe(bridge);
      source.off('error', onError);
      source.off('close', onClose);
    }
  }
  return size;
}

/** Stage a ZIP from an absolute path or Node Readable. Validate the returned directory before
 * promoting it to managed data. Call `cleanup()` in finally, including after a successful move. */
export async function importArchive(source, { tempRoot, signal } = {}) {
  signal?.throwIfAborted();
  if (typeof source === 'string' ? !path.isAbsolute(source) : !(source instanceof Readable)) {
    throw new TypeError('Cuebank ZIP source must be an absolute file path or a Node Readable.');
  }
  return staging(tempRoot, async (stage) => {
    const zip = path.join(stage, 'upload.zip');
    const directory = path.join(stage, 'unpacked');
    const archiveSize = await stageArchive(source, zip, signal);
    const handle = await open(zip, 'r');
    try {
      const { entries, tree } = await readIndex(handle, archiveSize, signal);
      await mkdir(directory, { mode: 0o700 });
      for (const node of tree.values()) {
        signal?.throwIfAborted();
        if (node.directory) await mkdir(path.join(directory, ...node.name.split('/')), { mode: 0o700 });
      }
      for (const entry of entries) {
        signal?.throwIfAborted();
        await extractEntry(handle, entry, directory, signal);
      }
    } finally {
      await handle.close();
    }
    await rm(zip);
    return { directory };
  });
}
