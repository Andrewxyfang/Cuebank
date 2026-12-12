import {execFile} from 'node:child_process';
import {mkdtemp,open,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {ffmpegExecutable} from '../core/ffmpeg.js';

// DSH 0.2.2-rc.5 has no serializable audio block. This trusted, request-local
// side channel is attached after projection/audit and never enters a session.
export const EXPERT_AUDIO = Symbol('cuebank expert audio');
export const MAX_EXPERT_AUDIO_BYTES = 10 * 1024 * 1024;
export const MAX_EXPERT_AUDIO_FILES = 8;
export const MAX_EXPERT_AUDIO_DURATION_MS = 10_000;
export const DASHSCOPE_AUDIO_DATA_URL_LIMIT = 10_000_000;
const dashscopeAudioPrefix = format => `data:audio/${format==='mp3'?'mpeg':'wav'};base64,`;
export const dashscopeAudioDataUrlLength = (size,format) => 4*Math.ceil(size/3) + dashscopeAudioPrefix(format).length;
export const EXPERT_AUDIO_FORMATS = Object.freeze({'audio/wav':'wav','audio/mpeg':'mp3'});

const failure = (code, message, status) => Object.assign(new Error(message), {code, ...(status === undefined ? {} : {status})});
const invalidAudio = () => failure('INVALID_REQUEST', '仅支持有效的 WAV 或 MP3 音频。');
const tooLarge = () => failure('INVALID_REQUEST', '单轮原生音频合计不得超过 10 MiB。');

function isWave(bytes) {
  if (bytes.length < 44 || bytes.toString('ascii',0,4) !== 'RIFF' || bytes.toString('ascii',8,12) !== 'WAVE') return false;
  const end = bytes.readUInt32LE(4) + 8;
  if (end !== bytes.length) return false;
  let hasFormat = false, hasData = false;
  for (let offset = 12; offset + 8 <= end;) {
    const kind = bytes.toString('ascii',offset,offset+4), size = bytes.readUInt32LE(offset+4);
    const next = offset + 8 + size + (size % 2);
    if (next > end) return false;
    if (kind === 'fmt ' && size >= 16) hasFormat = bytes.readUInt16LE(offset+10) > 0 && bytes.readUInt32LE(offset+12) > 0;
    if (kind === 'data' && size > 0) hasData = true;
    if (hasFormat && hasData) return true;
    offset = next;
  }
  return false;
}

const execFileAsync = promisify(execFile);
const sliceRate = 48000;
const sliceChannels = 2;
const sliceFrameBytes = sliceChannels * 2;
const wavHeaderBytes = 44;
const invalidRange = () => failure('INVALID_AUDIO_RANGE', '音频源区间无效或超出可解码范围。');
const durationExceeded = durationMs => Object.assign(
  failure('AUDIO_DURATION_LIMIT', '单个原生音频片段不得超过 10 秒。'), {durationMs});
function enforceDuration(durationMs) {
  if (durationMs > MAX_EXPERT_AUDIO_DURATION_MS) throw durationExceeded(durationMs);
}

// Ordinary PCM WAVs have an exact sample count without a decoder. Other WAV
// encodings and MP3 need decoding, not a bitrate or container-duration estimate.
function pcmWaveDuration(bytes) {
  let rate, frameBytes, dataBytes;
  for (let offset = 12; offset + 8 <= bytes.length;) {
    const kind = bytes.toString('ascii',offset,offset+4), size = bytes.readUInt32LE(offset+4);
    const next = offset + 8 + size + (size % 2);
    if (next > bytes.length) return undefined;
    if (kind === 'fmt ') {
      if (rate !== undefined || size < 16 || bytes.readUInt16LE(offset+8) !== 1) return undefined;
      const channels = bytes.readUInt16LE(offset+10), bits = bytes.readUInt16LE(offset+22);
      rate = bytes.readUInt32LE(offset+12);
      frameBytes = bytes.readUInt16LE(offset+20);
      if (!rate || !channels || ![8,16,24,32].includes(bits) || frameBytes !== channels * bits / 8 ||
          bytes.readUInt32LE(offset+16) !== rate * frameBytes) return undefined;
    } else if (kind === 'data') {
      if (dataBytes !== undefined) return undefined;
      dataBytes = size;
    }
    offset = next;
    if (offset !== bytes.length && offset + 8 > bytes.length) return undefined;
  }
  if (rate && dataBytes && dataBytes % frameBytes === 0) return (dataBytes / frameBytes) * 1000 / rate;
}

async function decodedDuration(bytes,format,signal) {
  // Probe the exact bytes to be sent, on a seekable file so MP3 gapless padding
  // is handled correctly. The input was already size-bounded in readExpertAudio.
  const dir = await mkdtemp(path.join(tmpdir(),'cuebank-expert-audio-'));
  try {
    const file = path.join(dir,`clip.${format}`);
    await writeFile(file,bytes,{signal,mode:0o600});
    const {stdout} = await execFileAsync(ffmpegExecutable('ffmpeg'), [
      '-nostdin','-v','error','-xerror','-nostats','-stats_period','60','-progress','pipe:1',
      '-protocol_whitelist','file,pipe','-f',format,'-i',file,
      '-map','0:a:0','-af','asetpts=N/SR/TB','-f','null','-',
    ], {windowsHide:true,maxBuffer:65536,timeout:20_000,signal});
    const matches = [...stdout.matchAll(/^out_time_us=(\d+)\r?$/gm)];
    const durationUs = Number(matches.at(-1)?.[1]);
    if (!Number.isSafeInteger(durationUs) || durationUs <= 0) throw invalidAudio();
    return durationUs / 1000;
  } catch (error) {
    signal?.throwIfAborted();
    throw invalidAudio();
  } finally { await rm(dir,{recursive:true,force:true,maxRetries:3,retryDelay:50}); }
}

async function sliceExpertAudio(item,format,remaining,signal) {
  const {startMs,endMs} = item.range;
  const framesPerMs = sliceRate / 1000;
  if (!Number.isSafeInteger(startMs) || startMs < 0 || startMs > Number.MAX_SAFE_INTEGER / framesPerMs ||
      (endMs !== undefined && (!Number.isSafeInteger(endMs) || endMs <= startMs || endMs > Number.MAX_SAFE_INTEGER / framesPerMs))) throw invalidRange();
  if (endMs !== undefined) enforceDuration(endMs - startMs);
  const limit = Math.min(remaining,MAX_EXPERT_AUDIO_BYTES) - wavHeaderBytes;
  const expectedBytes = endMs === undefined ? undefined : (endMs - startMs) * framesPerMs * sliceFrameBytes;
  if (limit < sliceFrameBytes || expectedBytes > limit) throw tooLarge();
  const trim = `atrim=start_sample=${startMs * framesPerMs}${endMs === undefined ? '' : `:end_sample=${endMs * framesPerMs}`}`;
  let pcm;
  try {
    // Force the expected single-file demuxer; no URLs, network protocols or playlist indirection.
    ({stdout:pcm} = await execFileAsync(ffmpegExecutable('ffmpeg'), [
      '-nostdin','-hide_banner','-loglevel','error','-xerror','-protocol_whitelist','file,pipe','-f',format,'-i',item.path,
      '-map','0:a:0','-af',`aresample=${sliceRate},${trim}`,'-ac',String(sliceChannels),'-c:a','pcm_s16le','-f','s16le','pipe:1',
    ], {encoding:'buffer',windowsHide:true,maxBuffer:limit,timeout:60_000,signal}));
  } catch (error) {
    signal?.throwIfAborted();
    if (error.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') throw tooLarge();
    throw failure('AUDIO_SLICE_FAILED','无法用本机 FFmpeg 读取音频源区间。');
  }
  if (!pcm.length || pcm.length % sliceFrameBytes || (expectedBytes !== undefined && pcm.length !== expectedBytes)) throw invalidRange();
  const durationMs = pcm.length / sliceFrameBytes / framesPerMs;
  enforceDuration(durationMs);
  // FFmpeg cannot backpatch a RIFF size on a pipe. Wrap the bounded PCM ourselves.
  const header = Buffer.alloc(wavHeaderBytes);
  header.write('RIFF',0); header.writeUInt32LE(pcm.length + 36,4);
  header.write('WAVEfmt ',8); header.writeUInt32LE(16,16); header.writeUInt16LE(1,20);
  header.writeUInt16LE(sliceChannels,22); header.writeUInt32LE(sliceRate,24);
  header.writeUInt32LE(sliceRate * sliceFrameBytes,28); header.writeUInt16LE(sliceFrameBytes,32);
  header.writeUInt16LE(16,34); header.write('data',36); header.writeUInt32LE(pcm.length,40);
  return {bytes:Buffer.concat([header,pcm]),format:'wav',durationMs};
}

export async function readExpertAudio(item, remaining, signal) {
  const format = Object.hasOwn(EXPERT_AUDIO_FORMATS, item.mime) ? EXPERT_AUDIO_FORMATS[item.mime] : undefined;
  if (!format) throw invalidAudio();
  signal?.throwIfAborted();
  const file = await open(item.path, 'r');
  try {
    const stat = await file.stat();
    if (!stat.isFile() || !stat.size) throw invalidAudio();
    if (item.expectedSize !== undefined && stat.size !== item.expectedSize) throw invalidAudio();
    if (item.range) return await sliceExpertAudio(item,format,remaining,signal);
    if (stat.size > remaining || stat.size > MAX_EXPERT_AUDIO_BYTES) throw tooLarge();
    // Read at most one extra byte to detect growth without an unbounded read.
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let offset = 0;
    while (offset < bytes.length) {
      signal?.throwIfAborted();
      const {bytesRead} = await file.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) break;
      offset += bytesRead;
    }
    if (offset !== stat.size) throw invalidAudio();
    const data = bytes.subarray(0, offset);
    let frame = 0;
    if (format === 'mp3' && data.length >= 10 && data.toString('ascii',0,3) === 'ID3' && !data.subarray(6,10).some(byte => byte > 127)) {
      frame = 10 + data.subarray(6,10).reduce((size, byte) => size * 128 + byte, 0) + (data[3] === 4 && (data[5] & 16) ? 10 : 0);
    }
    const mp3 = data.length >= frame + 4 && data[frame] === 0xff && (data[frame+1] & 0xe0) === 0xe0 &&
      (data[frame+1] & 0x18) !== 0x08 && (data[frame+1] & 0x06) === 0x02 && (data[frame+2] & 0xf0) !== 0xf0 && (data[frame+2] & 0x0c) !== 0x0c;
    if (format === 'wav' ? !isWave(data) : !mp3) throw invalidAudio();
    const durationMs = (format === 'wav' ? pcmWaveDuration(data) : undefined) ?? await decodedDuration(data,format,signal);
    enforceDuration(durationMs);
    return {bytes:data,format,durationMs};
  } finally { await file.close(); }
}

export function openAiAudioPart({bytes,format},protocol='openai') {
  if (!['wav','mp3'].includes(format) || !(bytes instanceof Uint8Array) || !bytes.length || bytes.length > MAX_EXPERT_AUDIO_BYTES) throw invalidAudio();
  const encoded=Buffer.from(bytes.buffer,bytes.byteOffset,bytes.byteLength).toString('base64');
  const data=protocol==='dashscope'?dashscopeAudioPrefix(format)+encoded:encoded;
  if(protocol==='dashscope'&&data.length>=DASHSCOPE_AUDIO_DATA_URL_LIMIT)throw failure('INVALID_REQUEST','百炼音频编码后须小于 10 MB，请缩短片段。');
  return {type:'input_audio',input_audio:{data,format}};
}

export async function requestExpertCompletion({baseUrl,apiKey,model,messages,signal,stream=false,maxTokens,temperature,stop,modalities,onSubmitted}) {
  signal?.throwIfAborted();
  const body = JSON.stringify({model,messages,stream,...(modalities?{modalities}:{}),...(stream?{stream_options:{include_usage:true}}:{}),
    ...(maxTokens === undefined?{}:{max_tokens:maxTokens}),...(temperature === undefined?{}:{temperature}),...(stop?.length?{stop}:{})});
  onSubmitted?.(); // Locally materialized request, about to enter fetch; not provider acceptance.
  const response = await fetch(`${baseUrl}/chat/completions`, {
    method:'POST', redirect:'manual', signal,
    headers:{Authorization:`Bearer ${apiKey}`,'Content-Type':'application/json',Accept:stream?'text/event-stream':'application/json'},
    body,
  }).catch(() => { throw failure(signal?.aborted?'ABORTED':'TRANSPORT','无法与模型供应商通信。'); });
  if (response.ok) return response;
  void response.body?.cancel().catch(() => {});
  const {status} = response;
  const code = status === 401 || status === 403 ? 'AUTH' : status === 429 ? 'RATE_LIMIT' :
    status === 408 || status === 504 ? 'TIMEOUT' : status >= 500 ? 'SERVER' : 'INVALID_REQUEST';
  throw failure(code,'供应商拒绝了咨询请求。',status);
}

async function* completionEvents(response) {
  if (!response.body) throw failure('EMPTY_RESPONSE','模型没有返回内容。');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let pending = '', data = [], dataLength = 0;
  // Bound individual SSE events even if upstream does not include newlines.
  const limit = 2 * 1024 * 1024;
  const decode = lines => {
    const text = lines.join('\n');
    if (text === '[DONE]') return null;
    try { return JSON.parse(text); }
    catch { throw failure('STREAM_CLOSED','模型响应格式无效。'); }
  };
  try {
    for (;;) {
      let record;
      try { record = await reader.read(); }
      catch { throw failure('TRANSPORT','模型响应流中断。'); }
      const {done,value} = record;
      pending += done ? decoder.decode() + '\n\n' : decoder.decode(value,{stream:true});
      if (pending.length > limit) throw failure('STREAM_CLOSED','模型响应块过大。');
      const lines = pending.split(/\r?\n/);
      pending = lines.pop();
      for (const line of lines) {
        if (line.startsWith('data:')) {
          const value = line.slice(5).replace(/^ /,'');
          dataLength += value.length + 1;
          if (dataLength > limit || data.length >= 4096) throw failure('STREAM_CLOSED','模型响应块过大。');
          data.push(value);
        } else if (!line && data.length) {
          const result = decode(data); data = []; dataLength = 0;
          if (result === null) return;
          yield result;
        }
      }
      if (done) return;
    }
  } finally { void reader.cancel().catch(() => {}); }
}

export async function* streamExpertAudio(options,{baseUrl,apiKey,readImage,audioProtocol='openai'}) {
  const marker = options[EXPERT_AUDIO];
  if (!marker?.attachments?.length || marker.attachments.length > MAX_EXPERT_AUDIO_FILES ||
      marker.attachments.reduce((sum,item)=>sum+(item.bytes?.byteLength??0),0) > MAX_EXPERT_AUDIO_BYTES || options.tools?.length) {
    throw failure('UNSUPPORTED_CONTENT','当前原生音频请求不受支持。');
  }
  const messages = [];
  if (typeof options.system === 'string' && options.system) messages.push({role:'system',content:options.system});
  let audioInserted = false;
  for (const item of options.messages ?? []) {
    if (item.role === 'assistant' || item.role === 'system') {
      const text = (item.content??[]).filter(block=>block.type==='text').map(block=>block.text).join('\n');
      if (text) messages.push({role:item.role,content:text});
      continue;
    }
    if (item.role !== 'user') continue;
    const content = [];
    for (const block of item.content ?? []) {
      if (block.type === 'text') content.push({type:'text',text:block.text});
      if (block.type === 'image') {
        const image = await readImage(block.attachment);
        if (!image?.data || !['image/png','image/jpeg','image/gif','image/webp'].includes(image.ref?.mediaType)) throw failure('UNSUPPORTED_CONTENT','无法读取咨询图片。');
        content.push({type:'image_url',image_url:{url:`data:${image.ref.mediaType};base64,${Buffer.from(image.data).toString('base64')}`}});
      }
    }
    if (item.id === marker.messageId && !audioInserted) {
      content.push(...marker.attachments.map(item=>openAiAudioPart(item,audioProtocol)));
      audioInserted = true;
    }
    if (content.length) messages.push({role:'user',content});
  }
  if (!audioInserted) throw failure('INVALID_REQUEST','无法定位当前音频咨询。');
  const timeout = AbortSignal.timeout(120_000);
  const signal = options.signal ? AbortSignal.any([timeout,options.signal]) : timeout;
  let text = '', finish;
  try {
    const response = await requestExpertCompletion({...options,baseUrl,apiKey,messages,signal,stream:true,onSubmitted:marker.onSubmitted,...(audioProtocol==='dashscope'?{modalities:['text']}:{})});
    for await (const event of completionEvents(response)) {
      if (event?.error) throw failure('SERVER','模型供应商未能完成音频咨询。');
      const prompt = event?.usage?.prompt_tokens, completion = event?.usage?.completion_tokens;
      const cached = event?.usage?.prompt_tokens_details?.cached_tokens;
      const valid = value => Number.isSafeInteger(value) && value >= 0;
      if (valid(prompt) && valid(completion)) {
        const cacheReadTokens = valid(cached) ? Math.min(cached,prompt) : 0;
        yield {type:'usage',usage:{inputTokens:prompt-cacheReadTokens,outputTokens:completion,cacheReadTokens}};
      }
      const choice = event?.choices?.[0];
      const delta = choice?.delta?.content;
      if (typeof delta === 'string' && delta) {
        if (!text) yield {type:'block-start',index:0,blockType:'text'};
        text += delta;
        yield {type:'text-delta',index:0,text:delta};
      }
      if (choice?.finish_reason) finish = choice.finish_reason;
    }
  } catch (error) {
    if (options.signal?.aborted) throw failure('ABORTED','咨询请求已取消。');
    if (timeout.aborted) throw failure('TIMEOUT','等待模型响应超时。');
    throw error;
  }
  if (!finish) throw failure('STREAM_CLOSED','模型响应流意外关闭。');
  if (!text) throw failure('EMPTY_RESPONSE','模型没有返回文本。');
  yield {type:'block-end',index:0,block:{type:'text',text}};
  if (finish !== 'stop' && finish !== 'length') throw failure('UNSUPPORTED_CONTENT','模型未正常返回咨询文本。');
  yield {type:'finish',reason:{kind:finish==='length'?'max-tokens':'stop'}};
}
