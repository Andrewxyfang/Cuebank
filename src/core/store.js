import {withProcessLock} from './process-lock.js';
import {constants,createReadStream} from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import {createHash,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {analyzeAudio} from './audio.js';
import {syncAudioPoints,audioRecord,rangePoints} from './audio-points.js';
import {ffmpegExecutable} from './ffmpeg.js';
import {MANAGED_AREAS,REFERENCE_MEDIA,managedParts,ownedPath,externalUrl,localAbsolute,assertDirectory,ensureArea,checkedManaged,copyLocal,copyTree,removeOwned} from './attachments.js';

export const AUDIO_TYPES = {'.mp3':'audio/mpeg','.wav':'audio/wav','.m4a':'audio/mp4','.aac':'audio/aac','.flac':'audio/flac','.ogg':'audio/ogg','.opus':'audio/ogg','.webm':'audio/webm'};
export const MAX_AUDIO = 100 * 1024 * 1024;
export const RENDER_TYPES={'.mp4':'video/mp4','.m4v':'video/mp4','.mov':'video/quicktime','.webm':'video/webm'};
const probe=promisify(execFile);
const PROJECT_SCHEMA = 3;
const locations = new WeakMap();
const missing = error => error.code==='ENOENT';
const plainObject = value => value!==null&&typeof value==='object'&&!Array.isArray(value);
async function filenameHash(file) {
  const hash=createHash('sha256');
  for await(const chunk of createReadStream(file))hash.update(chunk);
  return hash.digest('hex');
}
function projectPaths(project) {
  const files=new Set();
  const add=(value,area)=>{ if(ownedPath(value,area))files.add(value); };
  add(project.audioPath,'audio');
  for(const row of [...(project.renders??[]),...(project.archivedRenders??[])])add(row.path,'renders');
  for(const mark of project.marks) {
    for(const key of REFERENCE_MEDIA)add(mark.reference?.[key],'attachments');
    add(mark.workPath,'work');
  }
  return files;
}
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
export class CuebankError extends Error { constructor(message, status=400) { super(message); this.status=status; } }
const invalid = (message, status) => { throw new CuebankError(message,status); };
function text(value, label, limit) {
  if (typeof value !== 'string' || !value.trim() || value.length > limit) invalid(`${label}须为 1–${limit} 字符的文本`);
  return value.trim();
}
function time(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) invalid(`${label}须为有效的非负整数毫秒`);
  return value;
}
function span(args, allowPoint=false) {
  const startMs=time(args.startMs,'起点');
  const endMs=time(args.endMs,'终点');
  if (allowPoint ? endMs<startMs : endMs<=startMs) invalid(allowPoint?'终点不得早于起点':'区间终点必须大于起点');
  return {startMs,endMs};
}
const string = (value,label) => {
  if (typeof value!=='string') invalid(`${label}须为字符串`);
  return value;
};
function referenceFields(value) {
  if (!value || typeof value!=='object' || Array.isArray(value)) invalid('参考须为对象');
  const reference={};
  for (const key of ['image','video','audio','code','description']) {
    if (value[key]!==undefined) reference[key]=string(value[key],`参考 ${key}`);
  }
  for (const key of ['startMs','endMs','audioStartMs','audioEndMs']) {
    if (value[key]!==undefined) reference[key]=time(value[key],`参考 ${key}`);
  }
  return reference;
}

export function parseLrc(lrc, durationMs) {
  if (typeof lrc!=='string' || lrc.length>128000) invalid('LRC 歌词文本过大或无效');
  const rows=[];
  const offset=Number(lrc.match(/^\s*\[offset\s*:\s*([+-]?\d+)\s*\]/im)?.[1] ?? 0);
  if (!Number.isSafeInteger(offset)) invalid('LRC offset 超出范围');
  for (const line of lrc.split(/\r?\n/)) {
    const prefix=line.match(/^(?:\s*\[\d{1,5}:[0-5]\d(?:[.:]\d{1,3})?\])+/)?.[0];
    if (!prefix) continue;
    const times=[...prefix.matchAll(/\[(\d{1,5}):([0-5]\d)(?:[.:](\d{1,3}))?\]/g)];
    const lineText=line.slice(prefix.length).trim();
    for (const [,minutes,seconds,frac] of times) {
      const startMs=Math.max(0,(+minutes*60 + +seconds)*1000 + Number((frac??'').padEnd(3,'0')) - offset);
      if (startMs<durationMs) rows.push({startMs,text:lineText});
      if (rows.length>3000) invalid('歌词时间戳超过 3000 条');
    }
  }
  if (!rows.some(row=>row.text)) invalid('没有找到时间轴范围内的 LRC 歌词（例如 [00:12.30]歌词）');
  rows.sort((a,b)=>a.startMs-b.startMs);
  const groups=[];
  for (const row of rows) {
    const last=groups.at(-1);
    if (last?.startMs===row.startMs) { if(row.text) last.text=last.text ? `${last.text}\n${row.text}` : row.text; }
    else groups.push(row);
  }
  return groups.map((r,i)=>({...r,endMs:groups[i+1]?.startMs??durationMs})).filter(r=>r.text);
}

function markView(mark,includeCode) {
  if (includeCode!==false||mark.reference?.code===undefined) return mark;
  const {code,...reference}=mark.reference;
  return {...mark,reference:{...reference,hasCode:true}};
}
export function readRecord(project,{recordId,includeCode}) {
  const mark=project.marks.find(row=>row.id===recordId)??audioRecord(project,recordId);
  const activeRender=mark?null:project.renders?.find(row=>row.id===recordId);
  const archived=mark||activeRender?null:project.archivedRenders?.find(row=>row.id===recordId);
  const render=activeRender??(archived?{...archived,archived:true}:null);
  if (!mark&&!render) invalid('找不到该项目记录或渲染结果',404);
  return {projectId:project.id,revision:project.revision,...(mark?{mark:markView(mark,includeCode)}:{render}),
    annotations:(project.annotations??[]).filter(note=>note.recordId===recordId)};
}
function recordLinks(project,ids,self) {
  if (ids===undefined) return {};
  if (!Array.isArray(ids)||ids.some(id=>typeof id!=='string'||!uuid.test(id))) invalid('referenceRecordIds 须为记录 ID 数组');
  const links=[...new Set(ids)];
  if (links.includes(self)) invalid('记录不能引用自己');
  const existing=new Set(project.marks.map(mark=>mark.id));
  for (const id of links) if (!existing.has(id)&&!audioRecord(project,id)) invalid(`同一项目中找不到被引用的记录：${id}`,404);
  return {referenceRecordIds:links};
}

export function segment(project,args) {
  const {startMs,endMs}=span(args);
  const overlap=r=>r.startMs<endMs&&r.endMs>startMs;
  const marks=project.marks.filter(m=>m.startMs===m.endMs?m.startMs>=startMs&&m.startMs<=endMs:overlap(m)).map(m=>{
    const relation=m.startMs!==m.endMs?'overlap':m.startMs===startMs?'entry':m.startMs===endMs?'exit':'inside';
    return {...markView(m,args.includeCode),relation};
  }).sort((a,b)=>a.startMs-b.startMs);
  const renders=(project.renders??[]).filter(overlap);
  const beats=rangePoints(project.beats,startMs,endMs),lowEnergy=rangePoints(project.lowEnergy,startMs,endMs);
  const ids=new Set([...marks,...renders,...beats,...lowEnergy].map(row=>row.id));
  return {projectId:project.id,title:project.title,revision:project.revision,durationMs:project.durationMs,startMs,endMs,
    lyrics:project.lyrics.filter(overlap),beats,lowEnergy,marks,renders,
    annotations:(project.annotations??[]).filter(note=>ids.has(note.recordId))};
}

function makeMark(args,id=randomUUID()) {
  const kind=string(args.kind,'轨道名称');
  if (!kind.trim()) invalid('轨道名称不能为空');
  return {id,kind,...span(args,true),description:string(args.description,'记录描述'),
    ...(args.reference===undefined?{}:{reference:referenceFields(args.reference)}),
    ...(args.workPath==null?{}:{workPath:string(args.workPath,'工作目录')})};
}
function pruneEmptyTracks(project) {
  const active=new Set(project.marks.map(mark=>mark.kind));
  project.tracks=project.tracks.filter(track=>active.has(track.kind));
}
function ensureTrack(project,kind) {
  if (project.tracks.some(track=>track.kind===kind)) return false;
  project.tracks.push({kind});
  return true;
}
function syncDuration(project) {
  project.durationMs=project.marks.reduce((end,mark)=>Math.max(end,mark.endMs),project.audioDurationMs??0);
  project.durationMs=[...project.lyrics,...(project.renders??[])].reduce((end,row)=>Math.max(end,row.endMs),project.durationMs);
}
function checkedModeId(modeId) {
  if(typeof modeId!=='string'||(modeId!=='general-mv'&&!uuid.test(modeId)))invalid('模式 ID 无效');
  return modeId;
}
function newProject(id,title,modeId) {
  return {schema:PROJECT_SCHEMA,id,title,revision:1,updatedAt:new Date().toISOString(),durationMs:0,
    ...(modeId===undefined?{}:{modeId:checkedModeId(modeId)}),
    waveform:[],beats:[],lowEnergy:[],lyrics:[],marks:[],tracks:[],annotations:[],renders:[]};
}

export class CuebankStore {
  constructor(root,{analyze=analyzeAudio}={}) { this.root=path.resolve(root); this.analyze=analyze; this.locks=new Map(); this.importing=false; }
  get projectsRoot() { return path.join(this.root,'projects'); }
  dir(id) { if (typeof id!=='string' || !uuid.test(id)) invalid('项目 ID 无效'); return path.join(this.projectsRoot,id); }
  async projectDir(id) {
    const modern=this.dir(id);
    const parent=await fs.lstat(this.projectsRoot).catch(error=>{if(!missing(error))throw error;});
    if(parent&&!parent.isDirectory())invalid('项目存储目录不是普通目录',409);
    if(parent) {
      const info=await fs.lstat(modern).catch(error=>{if(!missing(error))throw error;});
      if(info) {
        if(!info.isDirectory())invalid('项目目录不是普通目录',409);
        return modern;
      }
    }
    const trashed=await fs.lstat(path.join(this.root,'.project-trash',id)).catch(error=>{if(!missing(error))throw error;});
    if(trashed)invalid('找不到项目',404);
    const legacy=path.join(this.root,id);
    const info=await fs.lstat(legacy).catch(error=>{if(!missing(error))throw error;});
    if(!info)invalid('找不到项目',404);
    if(!info.isDirectory())invalid('项目目录不是普通目录',409);
    return legacy;
  }
  directoryFor(project) { return locations.get(project)??this.dir(project.id); }
  resolveManagedPath(projectOrId,value,area) {
    const parts=managedParts(value,area);
    return parts?path.join(typeof projectOrId==='string'?this.dir(projectOrId):this.directoryFor(projectOrId),...parts):null;
  }
  async resolveReferencePath(project,value,area='attachments') {
    const parts=managedParts(value,area);
    if(parts) return checkedManaged(this.directoryFor(project),parts,area==='work').catch(()=>invalid('找不到项目内的素材',404));
    if(project.schema===2&&localAbsolute(value))return value;
    if(area==='attachments'&&externalUrl(value))return value;
    invalid('素材路径无效',404);
  }
  async read(id) {
    const dir=await this.projectDir(id),filename=path.join(dir,'project.json');
    const project=await fs.lstat(filename).then(info=>{
      if(!info.isFile())invalid('项目文件不是普通文件',409);
      return fs.readFile(filename,'utf8');
    }).then(JSON.parse).catch(error=>{if(missing(error))invalid('找不到项目',404);throw error;});
    if (project?.id!==id || ![2,PROJECT_SCHEMA].includes(project.schema)) invalid('项目文件版本或 ID 不匹配',409);
    locations.set(project,dir);
    syncAudioPoints(project);
    pruneEmptyTracks(project);
    return project;
  }
  async list() {
    const entries=async folder=>(await fs.readdir(folder,{withFileTypes:true}).catch(error=>{if(missing(error))return [];throw error;}))
      .filter(row=>row.isDirectory()&&uuid.test(row.name)).map(row=>row.name);
    const info=await fs.lstat(this.projectsRoot).catch(error=>{if(!missing(error))throw error;});
    const ids=new Set([...(info?.isDirectory()?await entries(this.projectsRoot):[]),...await entries(this.root)]);
    const projects=await Promise.all([...ids].map(async projectId=>{
      try { const {id,title,durationMs,updatedAt}=await this.read(projectId); return {id,title,durationMs,updatedAt}; }
      catch (e) { if(e.status===404||e.status===409) return null; throw e; }
    }));
    return projects.filter(Boolean).sort((a,b)=>b.updatedAt.localeCompare(a.updatedAt));
  }
  async projectGroups() {
    const raw=await fs.readFile(path.join(this.root,'project-groups.json'),'utf8').catch(error=>{
      if(error.code==='ENOENT')return '{"groups":[],"memberships":{}}';
      throw error;
    });
    return JSON.parse(raw);
  }
  changeProjectGroups({action,groupId,projectId,title}) {
    const next=(this.groupWrite??Promise.resolve()).catch(()=>{}).then(async()=>{
      const state=await this.projectGroups();
      const group=state.groups.find(row=>row.id===groupId);
      if(action==='create')state.groups.push({id:randomUUID(),title:text(title,'分组名称',120)});
      else if(action==='rename'||action==='delete') {
        if(!group)invalid('找不到项目分组',404);
        if(action==='rename')group.title=text(title,'分组名称',120);
        else {
          state.groups=state.groups.filter(row=>row.id!==groupId);
          for(const [id,assigned] of Object.entries(state.memberships))if(assigned===groupId)delete state.memberships[id];
        }
      } else if(action==='move') {
        await this.read(projectId);
        if(groupId===null)delete state.memberships[projectId];
        else {
          if(!group)invalid('找不到项目分组',404);
          state.memberships[projectId]=groupId;
        }
      } else invalid('未知分组操作');
      await fs.mkdir(this.root,{recursive:true});
      const temp=path.join(this.root,`groups-${randomUUID()}.tmp`);
      try {
        await fs.writeFile(temp,JSON.stringify(state),{flag:'wx'});
        await fs.rename(temp,path.join(this.root,'project-groups.json'));
      } finally { await fs.rm(temp,{force:true}); }
      return state;
    });
    this.groupWrite=next;
    return next;
  }
  audio(project) {
    if (project.audioName===undefined) return undefined;
    const ext=path.extname(project.audioName).toLowerCase();
    if (!Object.hasOwn(AUDIO_TYPES,ext)) invalid('音频格式无效');
    if(project.audioPath!==undefined&&project.audioPath!==`audio/source${ext}`)invalid('项目音频路径无效',409);
    const file=project.audioPath===undefined&&project.schema===2
      ?path.join(this.directoryFor(project),'source'+ext)
      :this.resolveManagedPath(project,project.audioPath,'audio');
    if(!file)invalid('项目音频路径无效',409);
    return {file,type:AUDIO_TYPES[ext]};
  }
  async initializeDirectory(dir) {
    await fs.mkdir(this.root,{recursive:true});
    await ensureArea(this.root,'projects');
    await fs.mkdir(dir);
    try { for(const area of MANAGED_AREAS)await ensureArea(dir,area); }
    catch(error) { await fs.rm(dir,{recursive:true,force:true}); throw error; }
  }
  // Called by the export integration while holding the project lock.
  async ensurePortable(id) {
    const legacy=await this.read(id);
    if(legacy.schema===PROJECT_SCHEMA&&this.directoryFor(legacy)===this.dir(id))return legacy;
    if(legacy.schema!==2)invalid('无法迁移此项目目录',409);
    const project=structuredClone(legacy),staged=path.join(this.projectsRoot,`.migration-${randomUUID()}`);
    await this.initializeDirectory(staged);
    locations.set(project,staged);
    try {
      const copy=async (source,relative)=>{
        const sourceInfo=await fs.lstat(source);
        if(!sourceInfo.isFile())invalid('无法迁移项目素材：需要普通文件',409);
        await fs.copyFile(source,this.resolveManagedPath(project,relative),constants.COPYFILE_EXCL);
      };
      const audio=this.audio(legacy);
      if(audio) {
        project.audioPath=`audio/source${path.extname(legacy.audioName).toLowerCase()}`;
        await copy(audio.file,project.audioPath);
      }
      for(const row of [...(project.renders??[]),...(project.archivedRenders??[])]) {
        row.path=`renders/render-${row.id}${row.ext}`;
        await copy(this.renderMedia(legacy,row.id).file,row.path);
      }
      const sources=new Map(),created=[];
      const adopt=async (value,area)=>{
        if(area==='attachments'&&externalUrl(value))return value;
        const key=JSON.stringify([area,value]);
        if(!sources.has(key)) {
          const source=await this.resolveReferencePath(legacy,value,area);
          sources.set(key,await this.storeMedia(project,source,area,created));
        }
        return sources.get(key);
      };
      for(const mark of project.marks) {
        for(const key of REFERENCE_MEDIA)if(mark.reference?.[key]!==undefined)mark.reference[key]=await adopt(mark.reference[key],'attachments');
        if(mark.workPath!==undefined)mark.workPath=await adopt(mark.workPath,'work');
      }
      project.schema=PROJECT_SCHEMA;
      const anchorMedia=new Map();
      for(const annotation of project.annotations??[]) {
        if(!annotation.anchor)continue;
        const {recordId}=annotation;
        if(!anchorMedia.has(recordId)) {
          const before=await this.annotationMedia(legacy,recordId).catch(()=>null);
          const after=before?await this.annotationMedia(project,recordId).catch(()=>null):null;
          anchorMedia.set(recordId,{before,after});
        }
        const {before,after}=anchorMedia.get(recordId);
        if(before?.mediaKey===annotation.anchor.mediaKey&&after)annotation.anchor.mediaKey=after.mediaKey;
      }
      await this.save(project);
      await fs.rename(staged,this.dir(id));
      locations.set(project,this.dir(id));
      return project;
    } catch(error) {
      await fs.rm(staged,{recursive:true,force:true});
      invalid(`无法迁移旧项目：${error.message}`,409);
    }
  }
  async importDirectory(directory,{modeId}={}) {
    const sourceDir=path.resolve(directory);
    let project;
    const referenced=new Set();
    const requirePath=(value,area)=>{
      if(!ownedPath(value,area))invalid('包内素材路径无效');
      referenced.add(value);
    };
    try {
      const filename=await checkedManaged(sourceDir,['project.json']);
      const info=await fs.stat(filename);
      if(info.size>16*1024*1024)invalid('包内项目文件过大',413);
      project=JSON.parse(await fs.readFile(filename,'utf8'));
      if(!plainObject(project)||project.schema!==PROJECT_SCHEMA||typeof project.id!=='string'||!uuid.test(project.id))invalid('包内项目版本或 ID 无效');
      project.title=text(project.title,'项目名称',120);
      for(const key of ['marks','tracks','annotations','renders','waveform','beats','lyrics']) {
        if(!Array.isArray(project[key]))invalid(`包内项目字段无效：${key}`);
      }
      if(project.archivedRenders!==undefined&&!Array.isArray(project.archivedRenders))invalid('包内历史成片无效');
      if(project.modeId!==undefined)checkedModeId(project.modeId);
      if(modeId!==undefined)project.modeId=checkedModeId(modeId);
      if(project.audioName!==undefined) {
        this.audio(project);
        requirePath(project.audioPath,'audio');
        time(project.audioDurationMs,'音频时长');
      } else if(project.audioPath!==undefined||project.audioDurationMs!==undefined)invalid('包内项目音频信息无效');
      const recordIds=new Set();
      const recordId=id=>{
        if(typeof id!=='string'||!uuid.test(id)||recordIds.has(id))invalid('包内记录 ID 无效或重复');
        recordIds.add(id);
      };
      if(project.lowEnergy!==undefined&&!Array.isArray(project.lowEnergy))invalid('包内低频数据无效');
      syncAudioPoints(project);
      for(const [rows,beat] of [[project.beats,true],[project.lowEnergy??[],false]]) {
        let last=-1;
        for(const point of rows) {
          if(!plainObject(point)||!Number.isSafeInteger(point.timeMs)||point.timeMs<=last||point.timeMs>=(project.audioDurationMs??0))invalid('包内音频点时间无效');
          if(beat?typeof point.strong!=='boolean':!Number.isFinite(point.value)||point.value<0||point.value>1)invalid('包内音频点数值无效');
          recordId(point.id);
          last=point.timeMs;
        }
      }
      project.marks=project.marks.map(row=>{
        if(!plainObject(row))invalid('包内记录无效');
        recordId(row.id);
        const mark=makeMark(row,row.id);
        for(const key of REFERENCE_MEDIA) {
          const value=mark.reference?.[key];
          if(value!==undefined&&!externalUrl(value))requirePath(value,'attachments');
        }
        if(mark.workPath!==undefined)requirePath(mark.workPath,'work');
        return {...mark,...recordLinks(project,row.referenceRecordIds,row.id)};
      });
      for(const row of [...project.renders,...(project.archivedRenders??[])]) {
        if(!plainObject(row))invalid('包内成片无效');
        recordId(row.id);
        span(row);
        if(time(row.durationMs,'成片时长')!==row.endMs-row.startMs)invalid('包内成片时长无效');
        if(!Object.hasOwn(RENDER_TYPES,row.ext)||row.path!==`renders/render-${row.id}${row.ext}`)invalid('包内成片路径无效');
        requirePath(row.path,'renders');
      }
      const annotationIds=new Set();
      for(const row of project.annotations) {
        if(!plainObject(row)||typeof row.id!=='string'||!uuid.test(row.id)||annotationIds.has(row.id)||!recordIds.has(row.recordId))invalid('包内批注无效');
        annotationIds.add(row.id);
        text(row.description,'批注',4000);
        if(row.anchor!==undefined) {
          if(!plainObject(row.anchor)||typeof row.anchor.mediaKey!=='string'||!/^[a-f0-9]{64}$/.test(row.anchor.mediaKey))invalid('包内帧批注无效');
          time(row.anchor.timeMs,'源视频帧时间');
        }
      }
      if(project.tracks.some(row=>!plainObject(row)||typeof row.kind!=='string'))invalid('包内轨道无效');
      for(const row of project.lyrics) {
        if(!plainObject(row)||typeof row.text!=='string')invalid('包内歌词无效');
        span(row);
      }
      // Persist only the project schema consumed by the store and client.
      project={...newProject(randomUUID(),project.title,project.modeId),
        ...(project.audioName===undefined?{}:{audioName:project.audioName,audioPath:project.audioPath,audioDurationMs:project.audioDurationMs}),
        ...Object.fromEntries(['marks','tracks','annotations','renders','archivedRenders','waveform','beats','lowEnergy','lyrics']
          .filter(key=>project[key]!==undefined).map(key=>[key,project[key]]))};
      pruneEmptyTracks(project);
      syncDuration(project);
    } catch(error) {
      if(error instanceof CuebankError)throw error;
      invalid(`无法读取包内项目：${error.message}`);
    }
    if(this.snapshotDesignAdvisors)project.designAdvisors=await this.snapshotDesignAdvisors();
    const staged=path.join(this.projectsRoot,`.import-${randomUUID()}`);
    await this.initializeDirectory(staged);
    locations.set(project,staged);
    try {
      for(const value of referenced) {
        const parts=managedParts(value),directory=parts[0]==='work';
        const file=await checkedManaged(sourceDir,parts,directory);
        const target=this.resolveManagedPath(project,value);
        if(directory)await copyTree(file,target);
        else await fs.copyFile(file,target,constants.COPYFILE_EXCL);
      }
      if(project.audioName&&!project.lowEnergy.length) {
        const analysis=await this.analyze(this.audio(project).file);
        project.lowEnergy=(analysis.lowEnergy??[]).filter(p=>p.timeMs<project.audioDurationMs);
      }
      await this.save(project);
      await fs.rename(staged,this.dir(project.id));
      locations.set(project,this.dir(project.id));
      return {project};
    } catch(error) {
      await fs.rm(staged,{recursive:true,force:true});
      invalid(`无法导入项目：${error.message}`);
    }
  }
  async createEmpty({title,modeId}) {
    const project=newProject(randomUUID(),text(title,'项目名称',120),modeId);
    if(this.snapshotDesignAdvisors)project.designAdvisors=await this.snapshotDesignAdvisors();
    const dir=this.dir(project.id);
    await this.initializeDirectory(dir);
    try { await this.save(project); return {project}; }
    catch(error) { await fs.rm(dir,{recursive:true,force:true}); throw error; }
  }
  async createFromPath({audioPath,title,modeId}) {
    const localPath=typeof audioPath==='string' && (process.platform==='win32'
      ? /^[a-z]:[\\/][^:]*$/i.test(audioPath)
      : path.isAbsolute(audioPath) && !audioPath.startsWith('//'));
    if (!localPath) invalid('audioPath 须为本机音频文件的绝对路径（不支持 URL 或网络共享路径）');
    return this.create(path.basename(audioPath),title,async()=>{
      let handle;
      try {
        handle=await fs.open(audioPath,constants.O_RDONLY|constants.O_NONBLOCK);
        const info=await handle.stat();
        if (!info.isFile() || !info.size) invalid('请选择非空的普通音频文件');
        if (info.size>MAX_AUDIO) invalid('音频不能超过 100 MiB',413);
        const bytes=Buffer.alloc(info.size+1);
        let offset=0;
        while (offset<bytes.length) {
          const {bytesRead}=await handle.read(bytes,offset,bytes.length-offset,offset);
          if (!bytesRead) break;
          offset+=bytesRead;
        }
        if (offset!==info.size || (await handle.stat()).mtimeMs!==info.mtimeMs) invalid('音频在读取期间已修改，请重试',409);
        return bytes.subarray(0,offset);
      } catch (error) {
        if (error instanceof CuebankError) throw error;
        invalid(error.code==='ENOENT'?'找不到音频文件':'无法读取音频文件',error.code==='ENOENT'?404:400);
      } finally { await handle?.close(); }
    },{modeId});
  }
  async addAudio({projectId,filename,source,expectedRevision}) {
    const audioName=text(path.win32.basename(text(filename,'音频名称',500)),'音频名称',250);
    return this.update(projectId,async (project,created)=>{
      if (project.audioName!==undefined) invalid('项目已有音频',409);
      const ext=path.extname(audioName).toLowerCase();
      if(!Object.hasOwn(AUDIO_TYPES,ext))invalid('音频格式无效');
      const audioPath=`audio/source${ext}`;
      const bytes=await source();
      if (!Buffer.isBuffer(bytes)||!bytes.length) invalid('请选择音频文件');
      if (bytes.length>MAX_AUDIO) invalid('音频不能超过 100 MiB',413);
      const dir=this.directoryFor(project);
      const file=path.join(await ensureArea(dir,'audio'),`source${ext}`);
      const handle=await fs.open(file,'wx');
      created.push(audioPath);
      try { await handle.writeFile(bytes); } finally { await handle.close(); }
      const analysis=await this.analyze(file).catch(error=>invalid(error.message||'无法分析音频',422));
      Object.assign(project,analysis,{audioName,audioPath,audioDurationMs:analysis.durationMs});
    },expectedRevision);
  }
  async create(filename,title,source,{modeId}={}) {
    if (this.importing) invalid('有一个音频正在导入，请等它完成后再创建项目',409);
    this.importing=true;
    try { return await this.createProject(filename,title,source,modeId); }
    finally { this.importing=false; }
  }
  async createProject(filename,title,source,modeId) {
    const audioName=text(path.win32.basename(text(filename,'音频名称',500)),'音频名称',250);
    const name=text(title||path.parse(audioName).name,'项目名称',120);
    const project=newProject(randomUUID(),name,modeId),dir=this.dir(project.id);
    if(this.snapshotDesignAdvisors)project.designAdvisors=await this.snapshotDesignAdvisors();
    const audioPath=`audio/source${path.extname(audioName).toLowerCase()}`;
    const {file}=this.audio({...project,audioName,audioPath});
    const body=typeof source==='function' ? await source() : source;
    if (!Buffer.isBuffer(body) || !body.length) invalid('请选择音频文件');
    if (body.length>MAX_AUDIO) invalid('音频不能超过 100 MiB',413);
    await this.initializeDirectory(dir);
    try {
      await fs.writeFile(file,body,{flag:'wx'});
      const analysis=await this.analyze(file).catch(error=>invalid(error.message||'无法分析音频',422));
      Object.assign(project,analysis,{audioName,audioPath,audioDurationMs:analysis.durationMs});
      await this.save(project);
      return {project};
    } catch(e) { await fs.rm(dir,{recursive:true,force:true}); throw e; }
  }
  async save(project) {
    syncAudioPoints(project);
    const dir=this.directoryFor(project), tmp=path.join(dir,`project-${randomUUID()}.tmp`);
    try { await fs.writeFile(tmp,JSON.stringify(project,null,2),{flag:'wx'}); await fs.rename(tmp,path.join(dir,'project.json')); }
    finally { await fs.rm(tmp,{force:true}); }
  }
  async withProjectLock(projectId,task) {
    this.dir(projectId);
    const previous=this.locks.get(projectId)??Promise.resolve();
    const next=previous.catch(()=>{}).then(()=>withProcessLock(this.root,'project:'+projectId,task));
    this.locks.set(projectId,next);
    try { return await next; } finally { if(this.locks.get(projectId)===next) this.locks.delete(projectId); }
  }
  async checkedProject(projectId,expectedRevision) {
    const project=await this.read(projectId);
    if (expectedRevision!==undefined && project.revision!==expectedRevision) invalid('项目版本已变化，请重新读取后再修改',409);
    return project;
  }
  async commitProject(project,result,previousFiles=projectPaths(project)) {
    pruneEmptyTracks(project);
    syncDuration(project);
    project.revision++;
    project.updatedAt=new Date().toISOString();
    await this.save(project);
    const active=projectPaths(project);
    await this.cleanup(project,[...previousFiles].filter(file=>!active.has(file)));
    return {project,...result};
  }
  async cleanup(project,files) {
    await Promise.all(files.map(file=>removeOwned(this.directoryFor(project),file).catch(()=>{})));
  }
  update(projectId,mutate,expectedRevision) {
    return this.withProjectLock(projectId,async()=>{
      const project=await this.checkedProject(projectId,expectedRevision);
      const previous=projectPaths(project),created=[];
      try { return await this.commitProject(project,await mutate(project,created),previous); }
      catch(error) { await this.cleanup(project,created); throw error; }
    });
  }
  // Reuse each existing mutation on one private draft, never on the shared store.
  batch(projectId,expectedRevision,items,run,single=false) {
    return this.update(projectId,async (project,created)=>{
      const draft=Object.create(this);
      draft.update=async (id,mutate)=>{
        if(id!==projectId) invalid('批次不能跨项目');
        const result=await mutate(project,created);
        syncDuration(project);
        return result??{};
      };
      const results=[];
      for(const [index,item] of items.entries()) {
        try {
          const result=await run(draft,item);
          if(single)return result;
          const id=result.mark?.id??result.annotation?.id??result.id??item.id;
          results.push({...(item.key!==undefined?{key:item.key}:{}),...(id?{id}:{}),...(item.action?{action:item.action}:{})});
        } catch(error) {
          if(!single)error.message=`items[${index}]: ${error.message}`;
          throw error;
        }
      }
      // A later edit/remove may have superseded a file copied earlier in this batch.
      const active=projectPaths(project);
      await this.cleanup(project,created.filter(file=>!active.has(file)));
      return {results};
    },expectedRevision);
  }
  async storeMedia(project,value,area,created) {
    if(area==='attachments'&&externalUrl(value))return value;
    if(ownedPath(value,area)&&projectPaths(project).has(value)) {
      await this.resolveReferencePath(project,value,area);
      return value;
    }
    if(!localAbsolute(value))invalid('素材须为本机绝对路径或 HTTP(S) 链接，工作目录须为本机绝对路径');
    try { return await copyLocal(this.directoryFor(project),area,value,created); }
    catch(error) { invalid(missing(error)?'找不到本机素材':`无法复制本机素材：${error.message}`,missing(error)?404:400); }
  }
  async populateMainAudio(project,mark,created) {
    if(this.audio(project)||!mark?.reference?.audio)return false;
    const value=mark.reference.audio;
    if(!ownedPath(value,'attachments'))return false;
    const ext=path.extname(value).toLowerCase();
    if(!Object.hasOwn(AUDIO_TYPES,ext))return false;
    const source=await this.resolveReferencePath(project,value);
    if((await fs.stat(source)).size>MAX_AUDIO)invalid('音频不能超过 100 MiB',413);
    const audioPath=`audio/source${ext}`;
    const dir=await ensureArea(this.directoryFor(project),'audio');
    const file=path.join(dir,`source${ext}`);
    const analysis=await this.analyze(source).catch(error=>invalid(error.message||'无法分析音频',422));
    await fs.copyFile(source,file,constants.COPYFILE_EXCL);
    created.push(audioPath);
    Object.assign(project,analysis,{audioName:path.basename(value),audioPath,audioDurationMs:analysis.durationMs});
    return true;
  }
  fullAudioRecord(mark) {
    const ref=mark.reference;
    return mark.startMs===0&&typeof ref?.audio==='string'&&!externalUrl(ref.audio)&&
      Object.hasOwn(AUDIO_TYPES,path.extname(ref.audio).toLowerCase())&&
      (ref.audioStartMs??0)===0&&ref.audioEndMs==null;
  }
  repairProjectMedia(projectId,recordId,expectedRevision) {
    return this.withProjectLock(projectId,async()=>{
      const previous=await this.checkedProject(projectId,expectedRevision);
      const candidates=previous.marks.filter(mark=>this.fullAudioRecord(mark)&&(recordId!==undefined||mark.kind==='音频'));
      const selected=recordId===undefined?(candidates.length===1?candidates[0]:null):candidates.find(mark=>mark.id===recordId);
      if(recordId!==undefined&&!selected)invalid('该记录没有从起点开始的完整本机音频',422);
      const project=await this.ensurePortable(projectId);
      if(!selected||this.audio(project))return {project};
      const created=[];
      try {
        if(!await this.populateMainAudio(project,project.marks.find(mark=>mark.id===selected.id),created))return {project};
        return await this.commitProject(project,{});
      } catch(error) {await this.cleanup(project,created);throw error;}
    });
  }
  async storeMarkMedia(project,mark,created,changes=mark) {
    if(changes.reference&&mark.reference)for(const key of REFERENCE_MEDIA) {
      if(mark.reference[key]!==undefined)mark.reference[key]=await this.storeMedia(project,mark.reference[key],'attachments',created);
    }
    if(changes.workPath!=null&&mark.workPath!==undefined)mark.workPath=await this.storeMedia(project,mark.workPath,'work',created);
  }
  deleteProject({projectId,expectedRevision}) {
    return this.withProjectLock(projectId,async()=>{
      const source=await this.projectDir(projectId);
      const info=await fs.lstat(source).catch(error=>{if(error.code==='ENOENT')invalid('找不到项目',404);throw error;});
      if (!info.isDirectory()) invalid('项目目录不是普通目录',409);
      const project=await this.checkedProject(projectId,expectedRevision);
      const trash=path.join(this.root,'.project-trash');
      await fs.mkdir(trash,{recursive:true});
      if (!(await fs.lstat(trash)).isDirectory()) invalid('项目回收目录不是普通目录',409);
      const trashPath=path.join(trash,projectId);
      try { await fs.lstat(trashPath); invalid('回收目录内已有同 ID 项目',409); }
      catch(error) { if(error.code!=='ENOENT')throw error; }
      for(let attempt=0;;attempt++) {
        try { await fs.rename(source,trashPath); break; }
        catch(error) {
          if (!['EPERM','EBUSY','EACCES'].includes(error.code))throw error;
          if(attempt===4)invalid('系统暂时无法移动项目目录。请关闭其他窗口中的项目或媒体预览后重试；项目未删除。',409);
          await new Promise(resolve=>setTimeout(resolve,75*(attempt+1)));
        }
      }
      return {projectId,title:project.title,revision:project.revision,trashPath};
    });
  }
  mark(args) {
    const next=makeMark(args);
    if(['节拍','低频能量'].includes(next.kind.trim()))invalid('音频点由程序自动生成，不可手建');
    return this.update(args.projectId,async (project,created)=>{
      const mark={...next,...recordLinks(project,args.referenceRecordIds,next.id)};
      await this.storeMarkMedia(project,mark,created);
      if(mark.kind==='音频'&&this.fullAudioRecord(mark))await this.populateMainAudio(project,mark,created);
      const trackCreated=ensureTrack(project,mark.kind);
      project.marks.push(mark);
      return {mark,trackCreated};
    });
  }
  edit({projectId,id,changes,expectedRevision}) {
    if (!changes||!Object.keys(changes).some(key=>['kind','startMs','endMs','description','reference','referenceRecordIds','workPath'].includes(key))) invalid('请提供至少一项记录修改');
    return this.update(projectId,async (project,created)=>{
      if(audioRecord(project,id))invalid('自动音频点只读',409);
      const i=project.marks.findIndex(m=>m.id===id);
      if (i<0) invalid('找不到该记录',404);
      const previous=project.marks[i];
      const values={...previous,...changes};
      if(typeof values.kind==='string'&&['节拍','低频能量'].includes(values.kind.trim()))invalid('音频点由程序自动生成，不可手建');
      if (changes.reference===null) delete values.reference;
      const mark={...makeMark(values,id),...recordLinks(project,values.referenceRecordIds,id)};
      await this.storeMarkMedia(project,mark,created,changes);
      if(changes.reference&&mark.kind==='音频'&&this.fullAudioRecord(mark))await this.populateMainAudio(project,mark,created);
      const trackCreated=ensureTrack(project,mark.kind);
      project.marks[i]=mark;
      return {mark,trackCreated};
    },expectedRevision);
  }
  remove({projectId,id,expectedRevision}) {
    return this.update(projectId,project=>{
      if(audioRecord(project,id))invalid('自动音频点只读',409);
      const i=project.marks.findIndex(m=>m.id===id);
      if (i<0) invalid('找不到该挂载',404);
      const usedBy=project.marks.filter(mark=>mark.referenceRecordIds?.includes(id)).map(mark=>mark.id);
      if (usedBy.length) invalid(`此记录仍被引用，请先解除关联：${usedBy.join('、')}`,409);
      project.marks.splice(i,1);
      project.annotations=(project.annotations??[]).filter(row=>row.recordId!==id);
    },expectedRevision);
  }
  lyrics({projectId,lrc,expectedRevision}) {
    return this.update(projectId,project=>{
      project.lyrics=parseLrc(lrc,project.audioDurationMs??project.durationMs);
    },expectedRevision);
  }
  renderMedia(project,renderId) {
    const render=[...(project.renders??[]),...(project.archivedRenders??[])].find(row=>row.id===renderId);
    if (!render) invalid('找不到该项目渲染结果',404);
    if(!uuid.test(render.id)||!Object.hasOwn(RENDER_TYPES,render.ext))invalid('成片路径无效',409);
    const filename=`render-${render.id}${render.ext}`;
    if(render.path!==undefined&&render.path!==`renders/${filename}`)invalid('成片路径无效',409);
    const file=render.path===undefined&&project.schema===2?path.join(this.directoryFor(project),filename):this.resolveManagedPath(project,render.path,'renders');
    if(!file)invalid('成片路径无效',409);
    return {file,type:RENDER_TYPES[render.ext]};
  }
  async submitRender({projectId,startMs,videoPath,expectedRevision}) {
    time(startMs,'项目起点');
    const local=typeof videoPath==='string'&&(process.platform==='win32'?/^[a-z]:[\\/][^:\0]*$/i.test(videoPath):path.isAbsolute(videoPath)&&!videoPath.startsWith('//')&&!videoPath.includes('\0'));
    const ext=local?path.extname(videoPath).toLowerCase():'';
    if (!Object.hasOwn(RENDER_TYPES,ext)) invalid('请选择本机 MP4、MOV 或 WebM 视频的绝对路径');
    const source=await fs.realpath(videoPath).catch(()=>invalid('找不到本机视频',404));
    if (!(await fs.stat(source)).isFile()) invalid('请选择普通视频文件');
    return this.withProjectLock(projectId,async()=>{
      const project=await this.checkedProject(projectId,expectedRevision);
      const previous=projectPaths(project),id=randomUUID(),filename=`render-${id}${ext}`;
      const renderPath=`renders/${filename}`;
      const file=path.join(await ensureArea(this.directoryFor(project),'renders'),filename);
      await (await fs.open(file,'wx')).close();
      try {
        await fs.copyFile(source,file);
        let meta;
        try {
          const {stdout}=await probe(ffmpegExecutable('ffprobe'),['-v','error','-protocol_whitelist','file,pipe','-format_whitelist','mov,matroska,webm','-select_streams','V:0','-show_entries','stream=index:format=duration','-of','json','-i',file],{timeout:15000,windowsHide:true,maxBuffer:65536});
          meta=JSON.parse(stdout);
        } catch { invalid('无法探测本机成片；请检查视频和 FFmpeg',422); }
        const durationMs=Math.round(Number(meta.format?.duration)*1000),endMs=startMs+durationMs;
        if (!meta.streams?.length||!Number.isSafeInteger(endMs)||!(durationMs>0)) invalid('无法取得成片画面或时长',422);
        const old=project.renders??[];
        const overlap=row=>row.startMs<endMs&&row.endMs>startMs;
        if (old.some(row=>overlap(row)&&(row.startMs<startMs||row.endMs>endMs))) invalid('新渲染结果不得部分覆盖已有区间',409);
        const render={id,startMs,endMs,durationMs,ext,path:renderPath};
        const replaced=new Set(old.filter(overlap).map(row=>row.id));
        project.renders=[...old.filter(row=>!replaced.has(row.id)),render].sort((a,b)=>a.startMs-b.startMs);
        // Keep notes on their original render ID, never transfer them to new footage.
        const annotatedReplacements=old.filter(row=>replaced.has(row.id)&&project.annotations?.some(note=>note.recordId===row.id));
        if(annotatedReplacements.length)(project.archivedRenders??=[]).push(...annotatedReplacements);
        return await this.commitProject(project,{render},previous);
      } catch(e) { await fs.rm(file,{force:true}); throw e; }
    });
  }
  removeRender({projectId,id,expectedRevision}) {
    return this.update(projectId,project=>{
      const render=project.renders?.find(row=>row.id===id);
      if(!render)invalid('找不到该项目渲染结果',404);
      if(project.annotations?.some(note=>note.recordId===id)) (project.archivedRenders??=[]).push(render);
      project.renders=project.renders.filter(row=>row.id!==id);
      return {id};
    },expectedRevision);
  }
  async annotationMedia(project,recordId) {
    const render=[...(project.renders??[]),...(project.archivedRenders??[])].find(row=>row.id===recordId);
    const ref=project.marks.find(row=>row.id===recordId)?.reference;
    const source=render?render.path:ref?.video;
    const area=render?'renders':'attachments';
    const file=source?await this.resolveReferencePath(project,source,area):render?this.renderMedia(project,recordId).file:null;
    if(!file)invalid('没有可用于帧批注的视频',404);
    let identity;
    if(managedParts(source,area)) {
      if(!Object.hasOwn(RENDER_TYPES,path.extname(file).toLowerCase()))invalid('没有可用于帧批注的本机视频',404);
      identity=['managed',source,await filenameHash(file)];
    } else if(/^https?:\/\//i.test(file)) {
      let url;
      try {url=new URL(file);} catch {invalid('视频链接无效',404);}
      if(!['http:','https:'].includes(url.protocol)||url.username||url.password)invalid('视频链接无效',404);
      identity=['url',url.href];
    } else {
      const isLocal=value=>process.platform==='win32'?/^[a-z]:[\\/][^:\0]*$/i.test(value):path.isAbsolute(value)&&!value.startsWith('//')&&!value.includes('\0');
      if(!isLocal(file)||!Object.hasOwn(RENDER_TYPES,path.extname(file).toLowerCase()))invalid('没有可用于帧批注的本机视频',404);
      const resolved=await fs.realpath(file).catch(()=>invalid('找不到源视频',404));
      if(!isLocal(resolved))invalid('没有可用于帧批注的本机视频',404);
      const info=await fs.stat(resolved,{bigint:true}).catch(()=>invalid('找不到源视频',404));
      if(!info.isFile()||!info.size)invalid('找不到源视频',404);
      identity=['file',resolved,...[info.dev,info.ino,info.size,info.mtimeNs,info.ctimeNs].map(String)];
    }
    const startMs=ref?.startMs??0,endMs=render?.durationMs??ref?.endMs;
    const owner=project.schema===2&&identity[0]!=='managed'?[project.id,recordId]:[recordId];
    const mediaKey=createHash('sha256').update(JSON.stringify([...owner,identity,startMs,endMs])).digest('hex');
    return {mediaKey,startMs,...(endMs!=null?{endMs}:{})};
  }
  async annotationAnchor(project,recordId,anchor) {
    if(!anchor||typeof anchor!=='object'||Array.isArray(anchor)||Object.keys(anchor).some(key=>!['mediaKey','timeMs','rect'].includes(key)))invalid('帧批注定位无效');
    const timeMs=time(anchor.timeMs,'源视频帧时间');
    const media=await this.annotationMedia(project,recordId);
    if(media.mediaKey!==anchor.mediaKey)invalid('批注对应的视频已改变，请重新选帧',409);
    if(timeMs<media.startMs||(media.endMs>media.startMs&&timeMs>=media.endMs))invalid('批注时间不在此视频区间内');
    const result={mediaKey:media.mediaKey,timeMs};
    if(anchor.rect!==undefined){
      const rect=anchor.rect;
      if(!rect||typeof rect!=='object'||Array.isArray(rect)||Object.keys(rect).length!==4)invalid('批注矩形无效');
      const {x,y,width,height}=rect;
      if(![x,y,width,height].every(Number.isFinite)||x<0||y<0||x>=1||y>=1||width<=0||height<=0||x+width>1+1e-9||y+height>1+1e-9)invalid('批注矩形须位于视频画面内');
      result.rect={x,y,width:Math.min(width,1-x),height:Math.min(height,1-y)};
    }
    return result;
  }
  annotate({projectId,recordId,description,anchor,expectedRevision}) {
    const note=text(description,'批注',4000);
    return this.update(projectId,async project=>{
      if (![project.marks,project.renders??[],project.beats??[],project.lowEnergy??[]].some(rows=>rows.some(row=>row.id===recordId))) invalid('找不到该记录或渲染结果',404);
      const saved=anchor===undefined?{}:{anchor:await this.annotationAnchor(project,recordId,anchor)};
      const annotation={id:randomUUID(),recordId,description:note,state:'unprocessed',...saved};
      (project.annotations??=[]).push(annotation);
      return {annotation};
    },expectedRevision);
  }
  editAnnotation({projectId,id,description,anchor,expectedRevision}) {
    if(description===undefined&&anchor===undefined)invalid('请填写需要更新的批注内容或定位');
    return this.update(projectId,async project=>{
      const annotation=project.annotations?.find(row=>row.id===id);
      if(!annotation)invalid('找不到该批注',404);
      if(description!==undefined)annotation.description=text(description,'批注',4000);
      if(anchor===null)delete annotation.anchor;
      else if(anchor!==undefined)annotation.anchor=await this.annotationAnchor(project,annotation.recordId,anchor);
      return {annotation};
    },expectedRevision);
  }
  removeAnnotation({projectId,id,expectedRevision}) {
    return this.update(projectId,project=>{
      const index=project.annotations?.findIndex(row=>row.id===id)??-1;
      if(index<0)invalid('找不到该批注',404);
      project.annotations.splice(index,1);
      return {id};
    },expectedRevision);
  }
  completeAnnotation({projectId,id,expectedRevision}) {
    return this.update(projectId,project=>{
      const annotation=project.annotations?.find(row=>row.id===id);
      if (!annotation) invalid('找不到该批注',404);
      annotation.state='processed';
      return {annotation};
    },expectedRevision);
  }
  rename({projectId,title,expectedRevision}) {
    const name=text(title,'项目名称',120);
    return this.update(projectId,project=>{project.title=name;},expectedRevision);
  }
}
