import { spawn } from 'node:child_process';
import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { ffmpegExecutable } from './ffmpeg.js';

const RATE = 12000;
const HOP = RATE / 100; // 10 ms
const MAX_MS = 2 * 60 * 60 * 1000;
export const ENERGY_STEP_MS = 100; // timestamp = left edge; retain partial tail
const AUDIO_FORMATS = 'aac,aiff,amr,ape,asf,avi,caf,flac,matroska,webm,mov,mp3,ogg,w64,wav,wv,mpegts';
const AUDIO_INPUT = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', AUDIO_FORMATS];
async function localFile(file) {
  if (typeof file !== 'string' || !file.trim()) throw new Error('请选择本地音频文件。');
  const absolute = resolve(file);
  if (file.trim().match(/^[a-z][a-z0-9+.-]*:\/\//i) || absolute.startsWith('\\\\')) throw new Error('仅支持本机音频文件，不支持网络地址。');
  if (!(await stat(absolute).catch(() => null))?.isFile()) throw new Error('找不到可读取的本地音频文件。');
  return absolute;
}

function command(executable, args, opts) {
  const { timeoutMs, maxBytes = 256 * 1024, onData, env } = opts;
  return new Promise((resolvePromise, reject) => {
    const child = spawn(ffmpegExecutable(executable), args, { shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env });
    const chunks = [];
    let length = 0, failure;
    const stop = (error) => {
      if (failure) return;
      failure = error;
      child.kill('SIGKILL');
    };
    const timer = setTimeout(() => stop(new Error('处理超时，请换用较短的音频。')), timeoutMs);
    child.stdout.on('data', (chunk) => {
      if (failure) return;
      try {
        if (onData) onData(chunk);
        else {
          length += chunk.length;
          if (length > maxBytes) throw new Error('工具输出超出限制。');
          chunks.push(chunk);
        }
      } catch (error) { stop(error); }
    });
    // Drain diagnostic output without forwarding private paths or retaining many bytes.
    child.stderr.resume();
    child.once('error', (error) => { failure ??= error; });
    child.once('close', (code) => {
      clearTimeout(timer);
      if (failure) return reject(failure);
      if (code !== 0) return reject(new Error(`${executable} 退出失败（${code ?? '已中断'}）。`));
      resolvePromise(Buffer.concat(chunks, length).toString('utf8'));
    });
  });
}

function quantile(sorted, fraction) {
  return sorted[Math.floor((sorted.length - 1) * fraction)] ?? 0;
}

function detectOnsets(novelty, peak, count, durationMs) {
  const prefix = new Float64Array(count + 1);
  for (let i = 0; i < count; i++) prefix[i + 1] = prefix[i] + novelty[i];
  const candidates = [];
  for (let i = 0; i < count; i++) {
    if (peak[i] < 0.001 || novelty[i] < 0.04) continue;
    const a = Math.max(0, i - 30), b = Math.min(count, i + 31);
    const mean = (prefix[b] - prefix[a] - novelty[i]) / Math.max(1, b - a - 1);
    if (novelty[i] <= mean * 2.6 + 0.028) continue;
    if (i > 0 && novelty[i] <= novelty[i - 1] || i + 1 < count && novelty[i] < novelty[i + 1]) continue;
    const hit = { i, strength: novelty[i] - mean };
    const prev = candidates.at(-1);
    // Keep only the stronger event when peaks are too close to be useful as markers.
    if (prev && i - prev.i < 11) {
      if (hit.strength > prev.strength) candidates[candidates.length - 1] = hit;
    } else candidates.push(hit);
  }
  const strengths = candidates.map(({ strength }) => strength).sort((a, b) => a - b);
  const strongAt = Math.max(0.14, quantile(strengths, 0.72), quantile(strengths, 0.5) * 1.12);
  return candidates.map(({ i, strength }) => ({ timeMs: Math.min(i * 10 + 5, durationMs - 1), strong: strength >= strongAt }));
}

export async function analyzeAudio(file) {
  const input = await localFile(file);
  let probe;
  try {
    probe = JSON.parse(await command('ffprobe', ['-v', 'error', ...AUDIO_INPUT, '-select_streams', 'a:0', '-show_entries', 'stream=codec_type,duration', '-of', 'json', '-i', input], { timeoutMs: 20000 }));
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('找不到 ffprobe，请安装 FFmpeg 并加入 PATH。');
    throw new Error('无法读取音频信息：文件可能损坏或格式不受支持。');
  }
  if (probe.streams?.[0]?.codec_type !== 'audio') throw new Error('这个文件没有可用的音轨。');
  const hintedDurationMs = Number(probe.streams[0].duration) * 1000;
  if (Number.isFinite(hintedDurationMs) && hintedDurationMs > MAX_MS) throw new Error('音频不能超过 2 小时。');

  // One low-resolution peak/novelty per 10 ms; no decoded PCM is retained across chunks.
  const peak = new Float32Array(MAX_MS / 10);
  const novelty = new Float32Array(peak.length);
  const lowA = 1 - Math.exp(-2 * Math.PI * 125 / RATE);
  const midA = 1 - Math.exp(-2 * Math.PI * 1600 / RATE);
  const envelope = [0, 0, 0];
  let samples = 0, count = 0, frameSamples = 0, p = 0, low = 0, mid = 0;
  let loEnergy = 0, midEnergy = 0, hiEnergy = 0, oddByte = -1;
  const lowEnergy = [];
  let sumLow = 0, lowSamples = 0;
  function flushLow() {
    if (!lowSamples) return;
    // Linear RMS of the existing 125 Hz low-pass; not peak-normalized by song.
    lowEnergy.push({timeMs:lowEnergy.length*ENERGY_STEP_MS,value:Number(Math.sqrt(sumLow/lowSamples).toFixed(6))});
    sumLow = lowSamples = 0;
  }
  function finishFrame() {
    sumLow += loEnergy;
    lowSamples += frameSamples;
    if (lowSamples >= RATE * ENERGY_STEP_MS / 1000) flushLow();
    const energy = [loEnergy, midEnergy, hiEnergy];
    let flux = 0;
    for (let band = 0; band < 3; band++) {
      const now = Math.log1p(70 * Math.sqrt(energy[band] / frameSamples));
      flux += Math.max(0, now - envelope[band]);
      envelope[band] = now;
    }
    novelty[count] = flux;
    peak[count++] = p;
    p = frameSamples = loEnergy = midEnergy = hiEnergy = 0;
  }
  function sample(raw) {
    const x = raw / 32768;
    low += lowA * (x - low);
    mid += midA * (x - mid);
    const m = mid - low, h = x - mid;
    p = Math.max(p, Math.abs(x));
    loEnergy += low * low;
    midEnergy += m * m;
    hiEnergy += h * h;
    samples++;
    if (++frameSamples === HOP) finishFrame();
  }
  try {
    await command('ffmpeg', ['-nostdin', '-hide_banner', '-v', 'error', '-xerror', ...AUDIO_INPUT, '-i', input,
      '-map', '0:a:0', '-vn', '-sn', '-dn', '-ac', '1', '-ar', String(RATE), '-f', 's16le', 'pipe:1'], {
      timeoutMs: 5 * 60 * 1000,
      onData(chunk) {
        const n = chunk.length;
        if (samples + Math.floor((n + Number(oddByte !== -1)) / 2) > MAX_MS / 1000 * RATE) throw new Error('音频不能超过 2 小时。');
        let i = 0;
        if (oddByte !== -1 && n) { sample((chunk.readInt8(0) << 8) | oddByte); oddByte = -1; i++; }
        for (; i + 1 < n; i += 2) sample(chunk.readInt16LE(i));
        if (i < n) oddByte = chunk[i];
      },
    });
  } catch (error) {
    if (error.code === 'ENOENT') throw new Error('找不到 ffmpeg，请安装 FFmpeg 并加入 PATH。');
    if (error.message.startsWith('ffmpeg ')) throw new Error('无法解码音轨：文件可能损坏或格式不受支持。');
    throw error;
  }
  const durationMs = Math.round(samples * 1000 / RATE);
  if (oddByte !== -1 || !Number.isSafeInteger(durationMs) || durationMs < 1 || durationMs > MAX_MS) throw new Error('音轨为空，或未能获得有效时长。');
  if (frameSamples) finishFrame();
  flushLow();
  if (lowEnergy.at(-1)?.timeMs >= durationMs) lowEnergy.pop();
  // Keep the legacy schema slot empty on new imports. Only the two point series are used.
  return {durationMs, waveform:[], lowEnergy, beats:detectOnsets(novelty, peak, count, durationMs)};
}
