import fs from 'node:fs/promises';
import { constants } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash, randomUUID } from 'node:crypto';
import { withProcessLock } from './process-lock.js';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CuebankError } from './store.js';
import { exportArchive } from './archive.js';
import { codeManifest, codeViews, saveCodes } from './reference-code.js';
import { audioMark,rangePoints } from './audio-points.js';
import { ffmpegExecutable } from './ffmpeg.js';

const exec = promisify(execFile);
const schema = 1;
const generalModeId = 'general-mv'; // Still readable for existing project bindings.
const bundledSeed = fileURLToPath(new URL('../../seed/', import.meta.url));
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const validModeId = id => typeof id === 'string' && (id === generalModeId || uuid.test(id));
const audioFormats = 'aac,aiff,amr,ape,asf,avi,caf,flac,matroska,webm,mov,mp3,ogg,w64,wav,wv,mpegts';
const attachmentKeys = ['image', 'video', 'audio'];
const skillLimit = 1024 * 1024;
const modeContentFile = 'mode-content.json';
const maxDesignAdvisors = 8;
const maxAdvisorDescriptionLength = 500;
const maxAdvisorSkillLength = skillLimit;
const maxAdvisorTrackLength = 120;
const maxModeEntries = 100;
const maxModeNameLength = 120;
const maxModeDescriptionLength = 4000;
const maxGranularityLength = 500;

function checkedSkill(value, label) {
  text(value, label, skillLimit);
  if (Buffer.byteLength(value) > skillLimit) invalid(`${label}超出大小限制`, 413);
  return value;
}

async function resolveSkill(body, filename, label) {
  if (body !== undefined && filename !== undefined) invalid(`${label}请选择文件或填写文本`);
  if (filename !== undefined) body = await readText(absoluteLocal(filename), skillLimit);
  return body === undefined ? undefined : checkedSkill(body, label);
}

async function readModeContent(directory) {
  const file = path.join(directory, modeContentFile);
  if (!await statEntry(file)) {
    return normalizeModeContent({ skill: await readText(path.join(directory, 'SKILL.md'), skillLimit) });
  }
  const value = await readJson(file);
  if (!object(value)) invalid('模式正文无效', 409);
  return normalizeModeContent(value);
}

function invalid(message, status = 400) {
  throw new CuebankError(message, status);
}

function text(value, label, limit) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) {
    invalid(`${label}须为 1–${limit} 字符的文本`);
  }
  return value.trim();
}

function milliseconds(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function object(value) {
  return value && typeof value === 'object' && !Array.isArray(value);
}

function advisorModel(value) {
  if (value === null) return null;
  if (!object(value)) invalid('咨询师模型配置无效');
  return { provider: text(value.provider, '模型供应商', 120), model: text(value.model, '模型 ID', 240) };
}

function modeEntries(value = [], label, normalize) {
  if (!Array.isArray(value) || value.length > maxModeEntries) invalid(`${label}最多 ${maxModeEntries} 项`);
  const names = new Set();
  return value.map(entry => {
    if (!object(entry)) invalid(`${label}配置无效`);
    const name = text(entry.name, `${label}名称`, maxModeNameLength);
    if (names.has(name)) invalid(`${label}名称重复：${name}`);
    names.add(name);
    return { name, ...normalize(entry) };
  });
}

function selectedNames(value, entries, label) {
  if (!Array.isArray(value) || value.length > maxModeEntries) invalid(`${label}最多 ${maxModeEntries} 项`);
  const names = new Set(entries.map(entry => entry.name));
  return [...new Set(value.map(item => {
    const name = text(item, label, maxModeNameLength);
    if (!names.has(name)) invalid(`${label}未定义：${name}`);
    return name;
  }))];
}

function checkAudioTrackNames(tracks) {
  if (Array.isArray(tracks) && tracks.some(t => ['节拍','低频能量'].includes(t?.name?.trim?.()))) {
    invalid('节拍和低频能量由内建音频轨维护，无需定义为模式轨道');
  }
}
function normalizeModeContent(value, { existingAdvisors } = {}) {
  const tracks = modeEntries(value.tracks, '模式轨道', entry => ({
    granularity: text(entry.granularity, '轨道颗粒度', maxGranularityLength),
    description: text(entry.description, '轨道说明', maxModeDescriptionLength),
  }));
  const reviewStandards = modeEntries(value.reviewStandards, '审核标准', entry => ({
    description: text(entry.description, '标准说明', maxModeDescriptionLength),
  }));
  const injection = value.productionInjection === undefined
    ? { trackNames: [], standardNames: [] }
    : value.productionInjection;
  if (!object(injection)) invalid('制作端注入配置无效');
  return {
    ...(value.title===undefined?{}:{title:text(value.title,'模式名称',120)}),
    skill: checkedSkill(value.skill, '制作端 Skill'),
    designSkill: value.designSkill == null ? null : checkedSkill(value.designSkill, '设计端 Skill'),
    // A ZIP can contain a reference to a different host. Cuebank never accesses it on import.
    enginePath: value.enginePath == null ? null : text(value.enginePath, '参考引擎位置', 4096),
    referenceCodes: codeManifest(value.referenceCodes),
    tracks,
    reviewStandards,
    productionInjection: {
      trackNames: selectedNames(injection.trackNames, tracks, '制作端注入轨道'),
      standardNames: selectedNames(injection.standardNames, reviewStandards, '制作端注入标准'),
    },
    designAdvisors: normalizeDesignAdvisors(value.designAdvisors, { existingAdvisors, tracks, reviewStandards }),
  };
}

function advisorRow(value, existing, tracks, reviewStandards) {
  if (!object(value)) invalid('设计咨询师配置无效');
  const id = value.id === undefined ? randomUUID() : value.id;
  if (typeof id !== 'string' || !uuid.test(id)) invalid('设计咨询师 ID 无效');
  if (!Array.isArray(value.tracks) || value.tracks.length > 30) invalid('咨询师轨道最多 30 个');
  const advisorTracks = [...new Set(value.tracks.map(track => text(track, '咨询师轨道', maxAdvisorTrackLength)))];
  const previous = existing.get(id);
  return {
    id,
    description: text(value.description, '咨询师职责', maxAdvisorDescriptionLength),
    tracks: advisorTracks,
    skill: text(value.skill, '咨询师 Skill', maxAdvisorSkillLength),
    modelOverride: advisorModel(value.modelOverride === undefined ? null : value.modelOverride),
    injectTrackNames: selectedNames(value.injectTrackNames === undefined ? previous?.injectTrackNames ?? [] : value.injectTrackNames,
      tracks, '咨询师注入轨道'),
    injectStandardNames: selectedNames(value.injectStandardNames === undefined ? previous?.injectStandardNames ?? [] : value.injectStandardNames,
      reviewStandards, '咨询师注入标准'),
  };
}

function normalizeDesignAdvisors(source = [], { existingAdvisors, tracks, reviewStandards }) {
  if (!Array.isArray(source) || source.length > maxDesignAdvisors) invalid('设计咨询师最多 8 个');
  const existing = new Map((existingAdvisors ?? []).map(row => [row.id, row]));
  const rows = source.map(row => advisorRow(row, existing, tracks, reviewStandards));
  const ids = new Set();
  for (const row of rows) {
    if (ids.has(row.id)) invalid('设计咨询师 ID 重复');
    ids.add(row.id);
  }
  return rows;
}

async function statEntry(filename) {
  return fs.lstat(filename).catch(error => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
}

async function entry(filename, type) {
  const stat = await statEntry(filename);
  if (!stat) invalid('找不到文件或目录', 404);
  if (type === 'directory' ? !stat.isDirectory() : !stat.isFile()) {
    invalid('需要普通文件或目录，不支持符号链接', 409);
  }
  return stat;
}

async function ensureDirectory(filename) {
  await fs.mkdir(filename, { recursive: true });
  await entry(filename, 'directory');
}

function absoluteLocal(filename) {
  if (typeof filename !== 'string' || filename.includes('\0') || !path.isAbsolute(filename) ||
      /^[\\/]{2}/.test(filename) || (process.platform === 'win32' && !/^[a-z]:[\\/][^:]*$/i.test(filename))) {
    invalid('请选择本机文件或目录的绝对路径');
  }
  return path.resolve(filename);
}

function portableName(name) {
  return typeof name === 'string' && name.length > 0 && !/[<>:"/\\|?*\x00-\x1f]/.test(name) &&
    !/[. ]$/.test(name) && !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(name);
}

function relativeParts(filename) {
  if (typeof filename !== 'string') invalid('参考资源路径无效');
  const parts = filename.split('/');
  if (!parts.every(portableName)) invalid('参考资源路径无效');
  return parts;
}

async function insideFile(root, filename, type = 'file') {
  const parts = relativeParts(filename);
  let current = root;
  for (const [index, part] of parts.entries()) {
    current = path.join(current, part);
    await entry(current, index === parts.length - 1 ? type : 'directory');
  }
  return current;
}

function remoteUrl(value) {
  if (typeof value !== 'string' || !/^https?:\/\//i.test(value)) return false;
  let url;
  try { url = new URL(value); }
  catch { invalid('参考媒体链接无效'); }
  if (url.username || url.password) invalid('参考媒体链接无效');
  return true;
}

async function readText(filename, byteLimit) {
  const stat = await entry(filename, 'file');
  if (stat.size > byteLimit) invalid('文件超出大小限制', 413);
  return fs.readFile(filename, 'utf8');
}

async function readJson(filename) {
  try { return JSON.parse(await readText(filename, 64 * 1024 * 1024)); }
  catch (error) {
    if (error instanceof SyntaxError) invalid('模式或参考的 JSON 文件无效', 409);
    throw error;
  }
}

async function writeJson(filename, value) {
  await fs.writeFile(filename, `${JSON.stringify(value, null, 2)}\n`, { flag: 'wx' });
}

async function copyTree(source, destination) {
  await entry(source, 'directory');
  const from = await fs.realpath(source);
  const destinationParent = await fs.realpath(path.dirname(destination));
  const relative = path.relative(from, path.join(destinationParent, path.basename(destination)));
  if (!relative || (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith(`..${path.sep}`))) {
    invalid('目标目录不能位于源目录内');
  }
  await copyDirectory(from, destination);
}

async function copyDirectory(source, destination) {
  await fs.mkdir(destination);
  const children = await fs.readdir(source, { withFileTypes: true });
  const seen = new Set();
  for (const child of children) {
    const name = child.name.normalize('NFC').toLowerCase();
    if (!portableName(child.name) || seen.has(name)) invalid('目录含有无法安全移植的名称');
    seen.add(name);
    const from = path.join(source, child.name);
    const to = path.join(destination, child.name);
    if (child.isDirectory()) await copyDirectory(from, to);
    else if (child.isFile()) await fs.copyFile(from, to, constants.COPYFILE_EXCL);
    else invalid('目录只能包含普通文件和目录');
  }
}

function modeMetadata(value, id) {
  if (!object(value) || value.schema !== schema || value.id !== id ||
      !validModeId(id) || typeof value.createdAt !== 'string' ||
      (value.builtIn !== undefined && typeof value.builtIn !== 'boolean')) {
    invalid('模式清单版本或 ID 无效', 409);
  }
  text(value.title, '模式名称', 120);
  return value;
}

function captureTags(tags) {
  if (!Array.isArray(tags) || tags.length > 30) invalid('参考标签最多 30 个');
  return [...new Set(tags.map(tag => text(tag, '标签', 60)))];
}

function referenceMetadata(value, id) {
  const origin = value?.origin;
  if (!object(value) || value.schema !== schema || value.id !== id || !uuid.test(id) ||
      typeof value.createdAt !== 'string' || !object(origin) || !uuid.test(origin.projectId) ||
      !milliseconds(origin.startMs) || !milliseconds(origin.endMs) || origin.endMs <= origin.startMs ||
      value.durationMs !== origin.endMs - origin.startMs ||
      (value.audioPath === undefined ? value.audioDurationMs !== undefined : value.audioPath !== 'audio.wav' ||
        !milliseconds(value.audioDurationMs) || !value.audioDurationMs || value.audioDurationMs > value.durationMs)) {
    invalid('参考清单版本、ID 或区间无效', 409);
  }
  text(value.title, '参考名称', 120);
  if (value.tags !== undefined) captureTags(value.tags);
  if (value.description !== undefined && (typeof value.description !== 'string' || value.description.length > 4000)) {
    invalid('参考说明须为最多 4000 字符的文本');
  }
  return value;
}

function intersects(row, startMs, endMs) {
  return row.startMs === row.endMs
    ? row.startMs >= startMs && row.startMs < endMs
    : row.startMs < endMs && row.endMs > startMs;
}

function rebase(row, startMs, endMs) {
  return { ...row, startMs: Math.max(startMs, row.startMs) - startMs, endMs: Math.min(endMs, row.endMs) - startMs };
}

function originOf(project, row) {
  return { projectId: project.id, recordId: row.id, startMs: row.startMs, endMs: row.endMs };
}

function linkedSelection(marks, startMs, endMs) {
  const edges = new Map(marks.map(mark => [mark.id, []]));
  const direct = new Set();
  for (const mark of marks) {
    if (intersects(mark, startMs, endMs)) direct.add(mark.id);
    for (const target of mark.referenceRecordIds ?? []) {
      if (!edges.has(target)) continue;
      edges.get(mark.id).push(target);
      edges.get(target).push(mark.id);
    }
  }
  const selected = new Set(direct);
  const queue = [...direct];
  for (let i = 0; i < queue.length; i++) {
    for (const next of edges.get(queue[i])) {
      if (selected.has(next)) continue;
      selected.add(next);
      queue.push(next);
    }
  }
  return { direct, selected };
}

async function clipAudio(executable, input, output, startMs, durationMs) {
  const local = absoluteLocal(input);
  await entry(local, 'file');
  const source = absoluteLocal(await fs.realpath(local));
  try {
    await exec(executable, [
      '-nostdin', '-n', '-hide_banner', '-v', 'error', '-xerror',
      '-protocol_whitelist', 'file,pipe', '-format_whitelist', audioFormats,
      '-ss', (startMs / 1000).toFixed(3), '-i', source, '-t', (durationMs / 1000).toFixed(3),
      '-map', '0:a:0', '-map_metadata', '-1', '-c:a', 'pcm_s16le', '-ar', '48000', '-ac', '2', '-f', 'wav', output,
    ], { timeout: 5 * 60 * 1000, maxBuffer: 128 * 1024, windowsHide: true });
  } catch (error) {
    if (error.code === 'ENOENT') invalid('找不到 ffmpeg，请安装 FFmpeg 并加入 PATH', 422);
    invalid('无法截取项目音频，请检查音频文件和 FFmpeg', 422);
  }
  return Math.min(durationMs, await wavDuration(output));
}

async function wavDuration(filename) {
  // Read RIFF chunks without loading the samples. FFmpeg writes 48 kHz stereo PCM.
  const handle = await fs.open(filename, 'r');
  try {
    const header = Buffer.alloc(12);
    const format = Buffer.alloc(16);
    const size = (await handle.stat()).size;
    let pcm = false;
    if ((await handle.read(header, 0, 12, 0)).bytesRead === 12 &&
        header.toString('ascii', 0, 4) === 'RIFF' && header.toString('ascii', 8, 12) === 'WAVE') {
      for (let offset = 12; offset + 8 <= size;) {
        if ((await handle.read(header, 0, 8, offset)).bytesRead !== 8) break;
        const bytes = header.readUInt32LE(4);
        if (offset + 8 + bytes > size) break;
        const kind = header.toString('ascii', 0, 4);
        if (kind === 'fmt ' && bytes >= 16 && (await handle.read(format, 0, 16, offset + 8)).bytesRead === 16) {
          pcm = format.readUInt16LE(0) === 1 && format.readUInt16LE(2) === 2 && format.readUInt32LE(4) === 48000 &&
            format.readUInt16LE(12) === 4 && format.readUInt16LE(14) === 16;
        } else if (kind === 'data' && pcm && bytes > 0 && bytes % 4 === 0) {
          return Math.max(1, Math.round(bytes / 192));
        }
        offset += 8 + bytes + (bytes % 2);
      }
    }
    invalid('参考音频为空或损坏', 422);
  } finally {
    await handle.close();
  }
}

async function captureTimeline(store, project, startMs, endMs, directory) {
  // Keep links to out-of-range points as linkedOnly records; in-range points stay on the audio lane.
  const pointRows=[];
  const targets=new Set(project.marks.flatMap(m=>m.referenceRecordIds??[]));
  for(const [points,beat] of [[project.beats,true],[project.lowEnergy,false]]) {
    for(const point of points??[])if(targets.has(point.id))pointRows.push(audioMark(point,beat));
  }
  const rows=project.marks.concat(pointRows);
  const { direct, selected } = linkedSelection(rows, startMs, endMs);
  const copies = new Map();
  async function copyMedia(source, directoryType = false) {
    if (!directoryType && remoteUrl(source)) return source;
    const local = absoluteLocal(source);
    const key = `${directoryType}:${local}`;
    if (copies.has(key)) return copies.get(key);
    const ext = path.extname(local).toLowerCase();
    const name = directoryType
      ? `media/work/${randomUUID()}`
      : `media/${randomUUID()}${/^\.[a-z\d]{1,10}$/.test(ext) ? ext : ''}`;
    const target = path.join(directory, name);
    if (directoryType) {
      await ensureDirectory(path.dirname(target));
      await copyTree(local, target);
    } else {
      await entry(local, 'file');
      await fs.copyFile(local, target, constants.COPYFILE_EXCL);
    }
    copies.set(key, name);
    return name;
  }

  const marks = [];
  for (const row of rows) {
    if (!selected.has(row.id)||((row.beat||row.lowEnergy)&&direct.has(row.id))) continue;
    const { startMs: _start, endMs: _end, ...original } = row;
    const mark = { ...(direct.has(row.id) ? rebase(row, startMs, endMs) : { ...original, linkedOnly: true }),
      origin: originOf(project, row) };
    if (mark.referenceRecordIds) mark.referenceRecordIds = mark.referenceRecordIds.filter(id => selected.has(id));
    if (row.reference) {
      mark.reference = { ...row.reference };
      for (const key of attachmentKeys) {
        const value = row.reference[key];
        if (value === undefined || value === '') continue;
        const source = await store.resolveReferencePath(project, value);
        mark.reference[key] = await copyMedia(source);
      }
    }
    if (row.workPath) mark.workPath = await copyMedia(await store.resolveReferencePath(project, row.workPath, 'work'), true);
    marks.push(mark);
  }
  const renders = [];
  for (const row of project.renders ?? []) {
    if (!intersects(row, startMs, endMs)) continue;
    const clipped = rebase(row, startMs, endMs);
    const { file } = await store.renderMedia(project, row.id);
    const source = row.path ? await store.resolveReferencePath(project, row.path, 'renders') : file;
    renders.push({ ...clipped, origin: originOf(project, row),
      path: await copyMedia(source),
      sourceStartMs: Math.max(0, startMs - row.startMs), sourceEndMs: Math.min(row.endMs, endMs) - row.startMs });
  }
  const sliced=points=>rangePoints(points,startMs,endMs).map(row=>({...row,timeMs:row.timeMs-startMs}));
  const beats=sliced(project.beats),lowEnergy=sliced(project.lowEnergy);
  const recordIds = new Set([...marks, ...renders,...beats,...lowEnergy].map(row => row.id));
  const kinds = new Set(marks.map(mark => mark.kind));
  const waveform = project.waveform ?? [];
  const audioDuration = project.audioDurationMs ?? project.durationMs;
  const sampleAt = (ms, round) => Math.min(waveform.length, round(ms / audioDuration * waveform.length));
  return {
    schema, startMs: 0, endMs: endMs - startMs, durationMs: endMs - startMs,
    marks, renders, tracks: (project.tracks ?? []).filter(track => kinds.has(track.kind)),
    annotations: (project.annotations ?? []).filter(note => recordIds.has(note.recordId)),
    lyrics: (project.lyrics ?? []).filter(row => intersects(row, startMs, endMs)).map(row => rebase(row, startMs, endMs)),
    beats,lowEnergy,
    waveform: audioDuration > 0 ? waveform.slice(sampleAt(startMs, Math.floor), sampleAt(endMs, Math.ceil)) : [],
  };
}

async function validateTimeline(directory, reference, timeline) {
  if (!object(timeline) || timeline.schema !== schema || timeline.startMs !== 0 ||
      timeline.endMs !== reference.durationMs || timeline.durationMs !== reference.durationMs ||
      !['tracks', 'marks', 'renders', 'annotations', 'lyrics', 'beats', 'waveform'].every(key => Array.isArray(timeline[key]))) {
    invalid('参考时间轴字段或时长无效', 409);
  }
  if (reference.audioPath) {
    const audio = await insideFile(directory, reference.audioPath);
    if (await wavDuration(audio) !== reference.audioDurationMs) invalid('参考音频实际时长与清单不符', 409);
  }
  const ids = new Set();
  const marks = new Set();
  for(const point of [...timeline.beats,...(timeline.lowEnergy??[])]) {
    if(point.id===undefined)continue; // Historical reference clips have no audio IDs.
    if(!uuid.test(point.id)||ids.has(point.id)||!milliseconds(point.timeMs)||point.timeMs>=timeline.durationMs)invalid('参考音频点无效',409);
    ids.add(point.id);marks.add(point.id);
  }
  for (const row of [...timeline.marks, ...timeline.renders]) {
    if (!object(row) || !uuid.test(row.id) || ids.has(row.id) || !object(row.origin) ||
        row.origin.projectId !== reference.origin.projectId || row.origin.recordId !== row.id ||
        !milliseconds(row.origin.startMs) || !milliseconds(row.origin.endMs) || row.origin.endMs < row.origin.startMs) {
      invalid('参考记录 ID 或来源无效', 409);
    }
    ids.add(row.id);
    if (row.linkedOnly === true) {
      if (row.startMs !== undefined || row.endMs !== undefined || intersects(row.origin, reference.origin.startMs, reference.origin.endMs)) {
        invalid('关联记录不能占用参考时间轴', 409);
      }
    } else if (!milliseconds(row.startMs) || !milliseconds(row.endMs) || row.endMs < row.startMs ||
        row.endMs > timeline.durationMs || row.startMs >= timeline.durationMs) {
      invalid('参考记录区间无效', 409);
    }
  }
  async function media(value, directoryType = false) {
    const parts = relativeParts(value);
    if (parts[0] !== 'media' || parts.length < 2) invalid('资源必须位于参考媒体目录', 409);
    await insideFile(directory, value, directoryType ? 'directory' : 'file');
  }
  for (const row of timeline.marks) {
    marks.add(row.id);
    if (row.workPath !== undefined) await media(row.workPath, true);
    if (row.reference !== undefined && !object(row.reference)) invalid('参考附件字段无效', 409);
    for (const key of attachmentKeys) {
      const value = row.reference?.[key];
      if (value === undefined || value === '' || remoteUrl(value)) continue;
      await media(value);
    }
  }
  for (const row of timeline.marks) {
    if (row.referenceRecordIds !== undefined &&
        (!Array.isArray(row.referenceRecordIds) || !row.referenceRecordIds.every(id => id !== row.id && marks.has(id)))) {
      invalid('参考时间轴含有无法定位的关联记录', 409);
    }
  }
  for (const row of timeline.renders) {
    if (row.linkedOnly === true || !milliseconds(row.sourceStartMs) || !milliseconds(row.sourceEndMs) ||
        row.sourceEndMs - row.sourceStartMs !== row.endMs - row.startMs || row.endMs === row.startMs) {
      invalid('参考成片源区间无效', 409);
    }
    await media(row.path);
  }
  for (const note of timeline.annotations) {
    if (!object(note) || !ids.has(note.recordId)) invalid('参考批注未关联到有效记录', 409);
  }
}

// Identify the shipped .5/.6 presets by their actual contents, never by ID alone.
// A local model binding is a preference, not an edit to the role definition.
export function presetFingerprint(title, content, scripts) {
  const { skill, tracks, reviewStandards, productionInjection, designAdvisors } = content;
  const seats = designAdvisors.map(({ modelOverride, ...seat }) => seat);
  const json = JSON.stringify([title, skill, tracks, reviewStandards, productionInjection, seats, scripts],
    (_, value) => typeof value === 'string' ? value.replace(/\r\n/g, '\n')
      : object(value) ? Object.fromEntries(Object.keys(value).sort().map(key => [key, value[key]])) : value);
  return createHash('sha256').update(json).digest('hex');
}

async function matchingPreset(directory, id, digest) {
  try {
    await entry(directory, 'directory');
    const meta = modeMetadata(await readJson(path.join(directory, 'mode.json')), id);
    if (!meta.builtIn) return;
    const content = await readModeContent(directory);
    if (content.enginePath || content.designSkill || content.referenceCodes.length ||
        (content.title !== undefined && content.title !== meta.title)) return;
    const expected = ['mode.json', modeContentFile, 'SKILL.md', 'scripts', 'references'];
    if ((await fs.readdir(directory)).some(name => !expected.includes(name))) return;
    const refs = path.join(directory, 'references');
    await entry(refs, 'directory');
    if ((await fs.readdir(refs)).length) return;
    if (await readText(path.join(directory, 'SKILL.md'), skillLimit) !== content.skill) return;
    const folder = path.join(directory, 'scripts');
    await entry(folder, 'directory');
    const scripts = Object.create(null);
    // The old packages shipped only flat text scripts. Never traverse custom trees.
    for (const item of await fs.readdir(folder, { withFileTypes:true })) {
      if (!item.isFile() || !item.name.endsWith('.py')) return;
      scripts[item.name] = await readText(path.join(folder, item.name), skillLimit);
    }
    if (presetFingerprint(meta.title, content, scripts) === digest) return { meta, content };
  } catch (error) {
    // A damaged or incomplete user mode must not prevent other modes from opening.
    if (!(error instanceof CuebankError) && error.code !== 'ENOENT') throw error;
  }
}

export class CuebankModes {
  constructor(root, { seedPath = bundledSeed, ffmpeg = ffmpegExecutable('ffmpeg') } = {}) {
    this.root = path.resolve(root);
    this.modesRoot = path.join(this.root, 'modes');
    this.trashRoot = path.join(this.root, '.mode-trash');
    this.defaultFile = path.join(this.modesRoot, '.default.json');
    this.seedPath = seedPath;
    this.ffmpeg = ffmpeg;
  }

  modeDir(modeId) {
    if (!validModeId(modeId)) invalid('模式 ID 无效');
    return path.join(this.modesRoot, modeId);
  }

  referenceDir(modeId, referenceId) {
    if (typeof referenceId !== 'string' || !uuid.test(referenceId)) invalid('参考 ID 无效');
    return path.join(this.modeDir(modeId), 'references', referenceId);
  }

  async init() {
    this.initializing ??= this.bootstrap().catch(error => {
      this.initializing = undefined;
      throw error;
    });
    await this.initializing;
  }

  async bootstrap() {
    await ensureDirectory(this.modesRoot);
    if (!this.seedPath) return;
    return withProcessLock(this.root, 'modes', () => this.installPresets());
  }

  async installPresets() {
    // The completion marker outlives trash cleanup. On interruption, resume only missing modes.
    const complete = path.join(this.modesRoot, '.seeded');
    const seeded = Boolean(await statEntry(complete));
    if (seeded && !await statEntry(path.join(this.seedPath, 'modes.json'))) return;
    await entry(this.seedPath, 'directory');
    const { modes, defaultModeId } = await readJson(path.join(this.seedPath, 'modes.json')) ?? {};
    if (!Array.isArray(modes) || !modes.every(mode => validModeId(mode?.id))) invalid('内置模式清单无效', 409);
    const ids = new Set(modes.map(mode => mode.id));
    if (ids.size !== modes.length || !ids.has(defaultModeId)) invalid('内置模式清单无效', 409);
    let archived = [];
    if (await statEntry(this.trashRoot)) {
      await entry(this.trashRoot, 'directory');
      archived = await fs.readdir(this.trashRoot);
    }
    const existing = await fs.readdir(this.modesRoot);
    const initializeDefault = !seeded && !archived.length &&
      !existing.some(name => name === '.default.json' || (validModeId(name) && !ids.has(name)));
    for (const { id, title, upgradeFrom } of modes) {
      const destination = this.modeDir(id);
      const pending = path.join(this.modesRoot, `.upgrading-${id}`);
      // Restore an interrupted swap, or archive the old mode if the new one is live.
      if (await statEntry(pending)) {
        await entry(pending, 'directory');
        modeMetadata(await readJson(path.join(pending, 'mode.json')), id);
        await fs.rename(pending, await statEntry(destination) ? this.backupPath(id) : destination);
      }
      let previous;
      if (await statEntry(destination)) {
        if (!upgradeFrom) continue;
        previous = await matchingPreset(destination, id, upgradeFrom);
        if (!previous) continue;
      } else if (seeded || archived.some(name => name.startsWith(`${id}-`))) continue;
      const source = await insideFile(this.seedPath, id, 'directory');
      const config = await readJson(path.join(source, 'config.json'));
      const skill = await readText(path.join(source, 'SKILL.md'), skillLimit);
      const scripts = path.join(source, 'scripts');
      checkAudioTrackNames(config.tracks);
      if (previous) {
        const bindings = new Map(previous.content.designAdvisors.map(row => [row.id, row.modelOverride]));
        config.designAdvisors = config.designAdvisors.map(row => ({ ...row, modelOverride: bindings.get(row.id) ?? null }));
        await this.writeMode({ ...previous.meta, title: text(title, '模式名称', 120) },
          { ...config, skill }, await statEntry(scripts) ? scripts : undefined, undefined, pending);
        await fs.rename(pending, this.backupPath(id));
        continue;
      }
      try {
        await this.writeMode({ schema, id, title: text(title, '模式名称', 120), createdAt: new Date().toISOString(), builtIn: true },
          { ...config, skill }, await statEntry(scripts) ? scripts : undefined);
      } catch (error) {
        // A concurrent startup may already have published this mode.
        if (error?.status !== 409 && !['EEXIST', 'ENOTEMPTY', 'EPERM'].includes(error?.code)) throw error;
        if (!await statEntry(destination)) throw error;
        await this.modeSummary(id);
      }
    }
    if (initializeDefault && (await this.modeSummary(defaultModeId)).builtIn) {
      await this.saveDefault(defaultModeId, { ifAbsent: true });
    }
    if (!seeded) await fs.writeFile(complete, '', { flag: 'wx' }).catch(error => {
      if (error.code !== 'EEXIST') throw error;
    });
  }

  backupPath(id) {
    return path.join(this.modesRoot, `.backup-${id}-${randomUUID()}`);
  }

  async mutate(task) {
    await this.init();
    const next = (this.pending ?? Promise.resolve()).catch(() => {}).then(() => withProcessLock(this.root, 'modes', task));
    this.pending = next;
    return next;
  }

  async stage(prefix, destination, populate, pending) {
    const stage = await fs.mkdtemp(path.join(this.modesRoot, `.${prefix}-`));
    try {
      const content = path.join(stage, 'content');
      const result = await populate(content);
      if (pending) await fs.rename(destination, pending);
      else if (await statEntry(destination)) invalid('该 ID 已经存在', 409);
      try { await fs.rename(content, destination); }
      catch (error) {
        if (pending) await fs.rename(pending, destination);
        throw error;
      }
      return result;
    } finally {
      await fs.rm(stage, { recursive: true, force: true });
    }
  }

  async writeMode(mode, input, scripts, codeInput, pending) {
    const content = normalizeModeContent(input);
    return this.stage('mode', this.modeDir(mode.id), async directory => {
      await fs.mkdir(directory);
      await writeJson(path.join(directory, 'mode.json'), mode);
      await fs.writeFile(path.join(directory, 'SKILL.md'), content.skill, { flag: 'wx' });
      if (scripts) await copyTree(scripts, path.join(directory, 'scripts'));
      else await fs.mkdir(path.join(directory, 'scripts'));
      await fs.mkdir(path.join(directory, 'references'));
      return saveCodes(directory, [], codeInput, async manifest => {
        const referenceCodes = await codeViews(directory, manifest, this.modeDir(mode.id));
        await writeJson(path.join(directory, modeContentFile), { ...content, referenceCodes: manifest });
        return { ...mode, ...content, referenceCodes, references: [] };
      });
    }, pending);
  }

  create({ title, skillPath, skillText, scriptsPath, designSkill, designSkillPath, enginePath,
    tracks, reviewStandards, productionInjection, designAdvisors, referenceCodes } = {}) {
    return this.mutate(async () => {
      checkAudioTrackNames(tracks);
      const skill = await resolveSkill(skillText, skillPath, '制作端 Skill');
      if (skill === undefined) invalid('请提供制作端 Skill');
      const design = designSkill === null && designSkillPath === undefined
        ? null : await resolveSkill(designSkill, designSkillPath, '设计端 Skill');
      const engine = enginePath == null ? null : absoluteLocal(text(enginePath, '参考引擎位置', 4096));
      const mode = { schema, id: randomUUID(), title: text(title, '模式名称', 120), createdAt: new Date().toISOString() };
      return this.writeMode(mode, { skill, designSkill: design, enginePath: engine, tracks, reviewStandards,
        productionInjection, designAdvisors }, scriptsPath === undefined ? undefined : absoluteLocal(scriptsPath), referenceCodes);
    });
  }

  update(modeId, { title, skillPath, skillText, designSkill, designSkillPath, enginePath,
    tracks, reviewStandards, productionInjection, designAdvisors, referenceCodes } = {}) {
    return this.mutate(async () => {
      const mode = await this.modeSummary(modeId);
      const directory = this.modeDir(modeId);
      const current = await readModeContent(directory);
      checkAudioTrackNames(tracks);
      const skill = await resolveSkill(skillText, skillPath, '制作端 Skill');
      const design = designSkill === null && designSkillPath === undefined
        ? null : await resolveSkill(designSkill, designSkillPath, '设计端 Skill');

      const content = normalizeModeContent({
        title: title===undefined?current.title:text(title,'模式名称',120),
        skill: skill ?? current.skill,
        designSkill: design === undefined ? current.designSkill : design,
        enginePath: enginePath === undefined ? current.enginePath : enginePath === null
          ? null : absoluteLocal(text(enginePath, '参考引擎位置', 4096)),
        tracks: tracks === undefined ? current.tracks : tracks,
        reviewStandards: reviewStandards === undefined ? current.reviewStandards : reviewStandards,
        productionInjection: productionInjection === undefined ? current.productionInjection : productionInjection,
        designAdvisors: designAdvisors === undefined ? current.designAdvisors : designAdvisors,
      }, { existingAdvisors: current.designAdvisors });
      const references = await this.referenceSummaries(modeId);
      return saveCodes(directory, current.referenceCodes, referenceCodes, async manifest => {
        content.referenceCodes = manifest;
        const views = await codeViews(directory, manifest);
        if (JSON.stringify(content) !== JSON.stringify(current)) {
          const temp = path.join(this.modesRoot, `.content-${randomUUID()}.tmp`);
          try {
            await writeJson(temp, content);
            await fs.rename(temp, path.join(directory, modeContentFile));
          } catch (error) {
            await fs.rm(temp, { force: true });
            throw error;
          }
        }
        return { ...mode, ...content, referenceCodes: views, references };
      });
    });
  }

  async modeSummary(modeId) {
    const directory = this.modeDir(modeId);
    await entry(this.modesRoot, 'directory');
    await entry(directory, 'directory');
    const mode=modeMetadata(await readJson(path.join(directory,'mode.json')),modeId);
    const contentFile=path.join(directory,modeContentFile);
    const content=await statEntry(contentFile)?await readJson(contentFile):null;
    return content?.title===undefined?mode:{...mode,title:text(content.title,'模式名称',120)};
  }

  async referenceSummaries(modeId) {
    const parent = await insideFile(this.modeDir(modeId), 'references', 'directory');
    const entries = await fs.readdir(parent, { withFileTypes: true });
    const summaries = await Promise.all(entries.filter(dir => dir.isDirectory() && uuid.test(dir.name)).map(async dir =>
      referenceMetadata(await readJson(path.join(parent, dir.name, 'reference.json')), dir.name)));
    return summaries.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id));
  }

  async defaultId() {
    if (!await statEntry(this.defaultFile)) return null;
    const { defaultModeId } = await readJson(this.defaultFile) ?? {};
    if (defaultModeId === null) return null;
    try { await this.modeSummary(defaultModeId); }
    catch (error) {
      if (error instanceof CuebankError && error.status === 404) return null;
      throw error;
    }
    return defaultModeId;
  }

  async list() {
    await this.init();
    await entry(this.modesRoot, 'directory');
    const entries = await fs.readdir(this.modesRoot, { withFileTypes: true });
    const modes = await Promise.all(entries.filter(dir => dir.isDirectory() && validModeId(dir.name))
      .map(async dir => {
        try { return { ...await this.modeSummary(dir.name), referenceCount: (await this.referenceSummaries(dir.name)).length }; }
        catch (error) {
          if (error instanceof CuebankError && error.status === 404) return null;
          throw error;
        }
      }));
    return { defaultModeId: await this.defaultId(), modes: modes.filter(Boolean).sort((a, b) =>
      b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id)) };
  }

  async read(modeId) {
    await this.init();
    const mode = await this.modeSummary(modeId);
    const directory = this.modeDir(modeId);
    const content = await readModeContent(directory);
    return { ...mode, ...content, referenceCodes: await codeViews(directory, content.referenceCodes),
      references: await this.referenceSummaries(modeId) };
  }

  exportArchive(modeId, options) {
    return this.mutate(async () => {
      await this.modeSummary(modeId);
      const directory = this.modeDir(modeId);
      const content = await readModeContent(directory);
      await codeViews(directory, content.referenceCodes, directory, true);
      return exportArchive(directory, options);
    });
  }

  async getDefault() {
    await this.init();
    const id = await this.defaultId();
    if (!id) return null;
    try { return await this.read(id); }
    catch (error) {
      if (error instanceof CuebankError && error.status === 404) return null;
      throw error;
    }
  }

  async saveDefault(defaultModeId, { ifAbsent = false } = {}) {
    const temp = path.join(this.modesRoot, `.default-${randomUUID()}.tmp`);
    try {
      await writeJson(temp, { defaultModeId });
      if (ifAbsent) {
        // Publish the complete file without replacing a concurrently saved choice.
        try { await fs.link(temp, this.defaultFile); }
        catch (error) {
          // Some Windows sandboxes and removable volumes disallow hard links.
          if (['EPERM','ENOTSUP','ENOSYS','EXDEV'].includes(error.code)) {
            try { await fs.copyFile(temp, this.defaultFile, constants.COPYFILE_EXCL); }
            catch (copyError) { if (copyError.code !== 'EEXIST') throw copyError; }
          } else if (error.code !== 'EEXIST') throw error;
        }
      } else {
        await fs.rename(temp, this.defaultFile);
      }
    } finally {
      await fs.rm(temp, { force: true });
    }
    return { defaultModeId };
  }

  setDefault(modeId) {
    return this.mutate(async () => {
      if (modeId !== null) await this.modeSummary(modeId);
      return this.saveDefault(modeId);
    });
  }

  delete(modeId) {
    return this.mutate(async () => {
      const mode = await this.modeSummary(modeId);
      const wasDefault = await this.defaultId() === modeId;
      await ensureDirectory(this.trashRoot);
      const trashPath = path.join(this.trashRoot, `${modeId}-${randomUUID()}`);
      await fs.rename(this.modeDir(modeId), trashPath);
      if (wasDefault) {
        try { await this.saveDefault(null); }
        catch (error) {
          await fs.rename(trashPath, this.modeDir(modeId));
          throw error;
        }
      }
      return { modeId, title: mode.title, trashPath, defaultModeId: await this.defaultId() };
    });
  }

  deleteReference(modeId, referenceId) {
    return this.mutate(async () => {
      await this.modeSummary(modeId);
      const directory = this.referenceDir(modeId, referenceId);
      await insideFile(this.modeDir(modeId), `references/${referenceId}`, 'directory');
      await ensureDirectory(this.trashRoot);
      const trashPath = path.join(this.trashRoot, `reference-${modeId}-${referenceId}-${randomUUID()}`);
      await fs.rename(directory, trashPath);
      return { modeId, referenceId };
    });
  }

  capture(store, { modeId, projectId, startMs, endMs, title, tags = [], description, expectedRevision } = {}) {
    return this.mutate(async () => {
      await this.modeSummary(modeId);
      await insideFile(this.modeDir(modeId), 'references', 'directory');
      if (!milliseconds(startMs) || !milliseconds(endMs) || endMs <= startMs) invalid('请选择有效的参考区间');
      if (description !== undefined && (typeof description !== 'string' || description.length > 4000)) {
        invalid('参考说明须为最多 4000 字符的文本');
      }
      tags = captureTags(tags);
      return store.withProjectLock(projectId, async () => {
        const project = await store.checkedProject(projectId, expectedRevision);
        if (endMs > project.durationMs) invalid('参考区间超出项目时长');
        const id = randomUUID();
        const reference = { schema, id, title: text(title ?? project.title, '参考名称', 120),
          createdAt: new Date().toISOString(), durationMs: endMs - startMs, tags,
          ...(description === undefined ? {} : { description }),
          origin: { projectId, title: project.title, revision: project.revision, startMs, endMs } };
        return this.stage('reference', this.referenceDir(modeId, id), async directory => {
          await fs.mkdir(directory);
          await fs.mkdir(path.join(directory, 'media'));
          const source = await store.audio(project);
          const audioEndMs = Math.min(endMs, project.audioDurationMs ?? project.durationMs);
          if (source && startMs < audioEndMs) {
            const audioFile = project.audioPath ? await store.resolveReferencePath(project, project.audioPath, 'audio') : source.file;
            reference.audioPath = 'audio.wav';
            reference.audioDurationMs = await clipAudio(this.ffmpeg, audioFile, path.join(directory, reference.audioPath),
              startMs, audioEndMs - startMs);
          }
          const timeline = await captureTimeline(store, project, startMs, endMs, directory);
          await validateTimeline(directory, reference, timeline);
          await writeJson(path.join(directory, 'reference.json'), reference);
          await writeJson(path.join(directory, 'timeline.json'), timeline);
          return { reference, timeline };
        });
      });
    });
  }

  async readReference(modeId, referenceId) {
    await this.init();
    await this.modeSummary(modeId);
    const directory = this.referenceDir(modeId, referenceId);
    await insideFile(this.modeDir(modeId), `references/${referenceId}`, 'directory');
    const reference = referenceMetadata(await readJson(path.join(directory, 'reference.json')), referenceId);
    const timeline = await readJson(path.join(directory, 'timeline.json'));
    await validateTimeline(directory, reference, timeline);
    return { reference, timeline };
  }

  async resolveReferencePath(modeId, referenceId, filename) {
    await this.init();
    const directory = this.referenceDir(modeId, referenceId);
    await this.modeSummary(modeId);
    await insideFile(this.modeDir(modeId), `references/${referenceId}`, 'directory');
    const parts = relativeParts(filename);
    if (filename !== 'audio.wav' && (parts[0] !== 'media' || parts.length < 2 || parts[1] === 'work')) {
      invalid('找不到参考媒体', 404);
    }
    return insideFile(directory, filename);
  }

  importDirectory(directory) {
    return this.mutate(async () => {
      const source = absoluteLocal(directory);
      await entry(source, 'directory');
      const original = await readJson(path.join(source, 'mode.json'));
      const originalId = original?.id;
      this.modeDir(originalId);
      modeMetadata(original, originalId);
      const id = await statEntry(this.modeDir(originalId)) ? randomUUID() : originalId;
      const mode = { schema, id, title: original.title, createdAt: original.createdAt, ...(original.builtIn === true ? { builtIn: true } : {}) };
      return this.stage('import', this.modeDir(id), async target => {
        const children = await fs.readdir(source);
        if (children.some(name => !['mode.json', 'SKILL.md', modeContentFile, 'scripts', 'references', 'reference-code'].includes(name))) {
          invalid('模式目录含有未知文件', 409);
        }
        const originalContent = await readModeContent(source);
        await codeViews(source, originalContent.referenceCodes, source, true);
        await copyTree(source, target);
        const content = await readModeContent(target);
        const referenceCodes = await codeViews(target, content.referenceCodes, this.modeDir(id), true);
        await fs.rm(path.join(target, modeContentFile), { force: true });
        await writeJson(path.join(target, modeContentFile), content);
        await ensureDirectory(path.join(target, 'scripts'));
        const parent = path.join(target, 'references');
        await ensureDirectory(parent);
        const references = [];
        for (const refId of await fs.readdir(parent)) {
          if (!uuid.test(refId)) invalid('导入的参考 ID 无效', 409);
          const refDirectory = await insideFile(target, `references/${refId}`, 'directory');
          const refChildren = await fs.readdir(refDirectory);
          if (refChildren.some(name => !['reference.json', 'timeline.json', 'audio.wav', 'media'].includes(name))) {
            invalid('参考目录含有未知文件', 409);
          }
          await ensureDirectory(path.join(refDirectory, 'media'));
          const reference = referenceMetadata(await readJson(path.join(refDirectory, 'reference.json')), refId);
          if (refChildren.includes('audio.wav') && !reference.audioPath) invalid('参考音频未登记', 409);
          await validateTimeline(refDirectory, reference, await readJson(path.join(refDirectory, 'timeline.json')));
          references.push(reference);
        }
        await fs.rm(path.join(target, 'mode.json'));
        await writeJson(path.join(target, 'mode.json'), mode);
        return { ...mode, ...content, referenceCodes, references: references.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || a.id.localeCompare(b.id)) };
      });
    });
  }
}
