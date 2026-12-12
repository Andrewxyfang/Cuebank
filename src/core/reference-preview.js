import {execFile} from 'node:child_process';
import {createHash,randomUUID} from 'node:crypto';
import {lstat,mkdir,readdir,rename,rm,stat} from 'node:fs/promises';
import path from 'node:path';
import {promisify} from 'node:util';
import {CuebankError} from './store.js';
import {ffmpegExecutable} from './ffmpeg.js';

const run=promisify(execFile);
const inputOptions=['-protocol_whitelist','file,pipe','-format_whitelist','mov,matroska,webm'];
const maxClipMs=10*60*1000;
const maxCacheBytes=512*1024*1024;
const fileName=/^[a-f0-9]{64}\.mp4$/;
const seconds=ms=>(ms/1000).toFixed(3);
const identity=info=>[info.dev,info.ino,info.size,info.mtimeMs,info.ctimeMs];
export const hasPreviewRange=({startMs,endMs})=>startMs!=null || endMs!=null;

async function ffmpeg(tool,args,timeout) {
  try {
    return (await run(ffmpegExecutable(tool),args,{windowsHide:true,timeout,killSignal:'SIGKILL',maxBuffer:256*1024})).stdout;
  } catch (error) {
    if (error.code==='ENOENT') throw new CuebankError('找不到 FFmpeg 或 ffprobe，请检查本机 PATH。',503);
    if (error.killed) throw new CuebankError('生成预览短片超时，请缩短参考区间后重试。',504);
    throw new CuebankError('无法生成预览短片，请检查源视频格式或文件是否损坏。',422);
  }
}

async function generate(source,range,temp) {
  const result=JSON.parse(await ffmpeg('ffprobe',[
    '-v','error',...inputOptions,'-select_streams','V:0','-show_entries','stream=index:format=duration','-of','json','-i',source,
  ],5000));
  const durationMs=Math.round(Number(result.format?.duration)*1000);
  const start=range.startMs??0, end=range.endMs??durationMs;
  if (!result.streams?.length || !Number.isSafeInteger(durationMs)) throw new CuebankError('无法读取源视频时长或画面。',422);
  if (start>=durationMs || end>durationMs || end<=start) throw new CuebankError('保存的参考片段超出源视频时长。',422);
  if (end-start>maxClipMs) throw new CuebankError('预览短片最长 10 分钟，请缩短参考区间。',422);
  await ffmpeg('ffmpeg',[
    '-nostdin','-v','error','-xerror','-threads','2',...inputOptions,'-ss',seconds(start),'-i',source,
    '-t',seconds(end-start),'-map','0:V:0','-map','0:a:0?','-map_metadata','-1','-map_chapters','-1',
    '-filter_threads','2','-vf',"scale=w='min(854,iw)':h='min(480,ih)':force_original_aspect_ratio=decrease:force_divisible_by=2",
    '-c:v','libx264','-threads','2','-preset','ultrafast','-crf','23','-maxrate','2M','-bufsize','4M','-pix_fmt','yuv420p',
    '-c:a','aac','-b:a','128k','-ac','2','-movflags','+faststart','-f','mp4',temp,
  ],45000);
  const output=JSON.parse(await ffmpeg('ffprobe',[
    '-v','error',...inputOptions,'-select_streams','V:0','-show_entries','stream=duration:format=duration','-of','json','-i',temp,
  ],5000));
  const actual=Number(output.format?.duration)*1000;
  if (!output.streams?.length || !Number.isFinite(actual) || actual<=0 || Math.abs(actual-(end-start))>120) {
    throw new CuebankError('生成的短片未覆盖保存区间，请检查源视频是否可完整读取。',422);
  }
}

async function fileInfo(file) {
  const info=await lstat(file).catch(error=>{if(error.code!=='ENOENT') throw error;});
  return info?.isFile() && info.size>0 ? info : null;
}

export class ReferencePreviewCache {
  constructor(root) {
    this.dir=path.join(root,'.reference-previews-v1');
    this.pending=new Map();
  }
  key(source,info,range) {
    return createHash('sha256').update(JSON.stringify([source,identity(info),range.startMs??0,range.endMs??null])).digest('hex');
  }
  file(key) { return path.join(this.dir,key+'.mp4'); }
  async prepare(source,info,range) {
    const key=this.key(source,info,range), file=this.file(key);
    if (await fileInfo(file)) return key;
    let task=this.pending.get(key);
    if (!task) {
      if (this.pending.size>=1) throw new CuebankError('正在生成另一段参考预览，请稍后重试。',503);
      task=this.build(source,info,range,key);
      this.pending.set(key,task);
    }
    try { await task; return key; }
    finally { if (this.pending.get(key)===task) this.pending.delete(key); }
  }
  async build(source,info,range,key) {
    await mkdir(this.dir,{recursive:true,mode:0o700});
    if (!(await lstat(this.dir)).isDirectory()) throw new CuebankError('预览缓存目录不可用。',500);
    const temp=path.join(this.dir,`.${randomUUID()}.tmp.mp4`);
    const file=this.file(key);
    try {
      await generate(source,range,temp);
      if (this.key(source,await stat(source),range)!==this.key(source,info,range)) {
        throw new CuebankError('生成期间源视频发生变化，请重试。',409);
      }
      await rename(temp,file);
      await this.prune(file).catch(()=>{});
    } finally { await rm(temp,{force:true}); }
  }
  async prune(keep) {
    let total=0;
    const entries=[];
    for (const name of await readdir(this.dir)) {
      if (!fileName.test(name)) continue;
      const file=path.join(this.dir,name), info=await fileInfo(file);
      if (!info) continue;
      total+=info.size;
      if (file!==keep) entries.push({file,info});
    }
    for (const {file,info} of entries.sort((a,b)=>a.info.mtimeMs-b.info.mtimeMs)) {
      if (total<=maxCacheBytes) break;
      try { await rm(file,{force:true}); total-=info.size; } catch { /* A currently playing file may be locked. */ }
    }
  }
}
