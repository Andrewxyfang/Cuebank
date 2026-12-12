import {createReadStream} from 'node:fs';
import {lstat, readdir, readFile, unlink} from 'node:fs/promises';
import {join, resolve} from 'node:path';

const IMAGE_ID = /^sha256:([a-f0-9]{64})$/i;
const DIGEST = /^[a-f0-9]{64}$/i;
const MENTIONED_IMAGE_ID = /sha256:([a-f0-9]{64})(?![a-f0-9])/gi;

async function checkedEntry(filename, isExpectedType, optional = false) {
  const info = await lstat(filename).catch(error => {
    if (optional && error.code === 'ENOENT') return null;
    throw error;
  });
  if (info && !isExpectedType(info)) throw new Error(`Unexpected consultation storage entry: ${filename}`);
  return info;
}

const isDirectory = info => info.isDirectory();
const isFile = info => info.isFile();

function scanRecord(text, filename, visitString) {
  let value;
  try {
    value = JSON.parse(text);
  } catch (cause) {
    throw new Error(`Cannot read consultation references from ${filename}`, {cause});
  }
  const pending = [value];
  while (pending.length) {
    const next = pending.pop();
    if (typeof next === 'string') {
      visitString(next);
    } else if (next && typeof next === 'object') {
      for (const [key, child] of Object.entries(next)) {
        visitString(key);
        pending.push(child);
      }
    }
  }
}

async function scanSessionLog(filename, visitString) {
  await checkedEntry(filename, isFile);
  let partial = '';
  // DSH writes newline-delimited UTF-8 with compression disabled. Keep only
  // one chunk plus any incomplete record in memory, even for long sessions.
  for await (const chunk of createReadStream(filename, {encoding: 'utf8'})) {
    const lines = (partial + chunk).split('\n');
    partial = lines.pop();
    for (const line of lines) {
      if (line.trim()) scanRecord(line, filename, visitString);
    }
  }
  if (partial.trim()) scanRecord(partial, filename, visitString);
}

async function scanSessions(directory, visitString) {
  for (const entry of await readdir(directory, {withFileTypes: true})) {
    const filename = join(directory, entry.name);
    if (/\.jsonl$/i.test(entry.name)) {
      await scanSessionLog(filename, visitString);
    } else if (/\.jsonl\.(?:zstd|gz)$/i.test(entry.name)) {
      throw new Error(`Cannot read consultation references from ${filename}`);
    } else if (entry.isDirectory()) {
      await checkedEntry(filename, isDirectory);
      await scanSessions(filename, visitString);
    } else if (!entry.isFile()) {
      throw new Error(`Cannot read consultation references from ${filename}`);
    }
  }
}

async function scanConsultation(directory, visitString, optional = false) {
  if (!await checkedEntry(directory, isDirectory, optional)) return;
  const ledger = join(directory, 'consultations.json');
  if (await checkedEntry(ledger, isFile, true)) {
    scanRecord(await readFile(ledger, 'utf8'), ledger, visitString);
  }
  const sessions = join(directory, 'sessions');
  if (await checkedEntry(sessions, isDirectory, true)) await scanSessions(sessions, visitString);
  const advisors = join(directory, 'advisors');
  if (await checkedEntry(advisors, isDirectory, true)) {
    for (const entry of await readdir(advisors, {withFileTypes: true})) {
      await scanConsultation(join(advisors, entry.name), visitString);
    }
  }
}

/** Return the bare, lowercase SHA-256 digests found in a project's ledger and sessions. */
export async function collectConsultationImageCandidates(directory) {
  const candidates = new Set();
  await scanConsultation(resolve(directory), value => {
    const match = IMAGE_ID.exec(value);
    if (match) candidates.add(match[1].toLowerCase());
  }, true);
  return candidates;
}

/**
 * Remove candidate image objects with no remaining references. The caller
 * serializes consultation writes across collection, project removal, and this scan.
 * Returns bare, lowercase SHA-256 digests of the objects actually removed.
 */
export async function removeUnreferencedConsultationImages(root, candidates) {
  const unreferenced = new Set();
  for (const value of candidates) {
    if (typeof value !== 'string') continue;
    const digest = IMAGE_ID.exec(value)?.[1] ?? value;
    if (DIGEST.test(digest)) unreferenced.add(digest.toLowerCase());
  }
  const removed = new Set();
  if (!unreferenced.size) return removed;

  root = resolve(root);
  if (!await checkedEntry(root, isDirectory, true)) return removed;
  const consultations = join(root, 'design-consultations');
  if (await checkedEntry(consultations, isDirectory, true)) {
    const retainMentioned = value => {
      for (const match of value.matchAll(MENTIONED_IMAGE_ID)) unreferenced.delete(match[1].toLowerCase());
    };
    for (const entry of await readdir(consultations, {withFileTypes: true})) {
      // Ordinary files at this level are not project directories. A link or
      // unknown entry could hide a project, so scanConsultation rejects it.
      if (!entry.isFile()) await scanConsultation(join(consultations, entry.name), retainMentioned);
    }
  }
  if (!unreferenced.size) return removed;

  let objects = root;
  for (const segment of ['expert-models', 'attachments', 'v1', 'objects']) {
    objects = join(objects, segment);
    if (!await checkedEntry(objects, isDirectory, true)) return removed;
  }
  const paths = new Map();
  for (const digest of unreferenced) {
    const bucket = join(objects, digest.slice(0, 2));
    if (!await checkedEntry(bucket, isDirectory, true)) continue;
    const filename = join(bucket, digest);
    if (await checkedEntry(filename, isFile, true)) paths.set(digest, filename);
  }
  for (const [digest, filename] of paths) {
    await unlink(filename);
    removed.add(digest);
  }
  // DSH request-image cache keys hash the attachment ID together with route
  // dimensions and encoding parameters, with no reverse attribution on disk.
  return removed;
}
