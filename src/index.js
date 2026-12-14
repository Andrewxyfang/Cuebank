import {constants,createReadStream,readFileSync} from 'node:fs';
import {mkdir,open,readFile,realpath,stat} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {CuebankModes} from './core/modes.js';
import {injectedModeSkill,modeSkillViews} from './core/mode-skill.js';
import {exportArchive,importArchive} from './core/archive.js';
import {homedir} from 'node:os';
import path from 'node:path';
import {pipeline} from 'node:stream/promises';
import {CuebankStore,CuebankError,AUDIO_TYPES,MAX_AUDIO,RENDER_TYPES,readRecord,segment} from './core/store.js';
import {hasPreviewRange,ReferencePreviewCache} from './core/reference-preview.js';

import {createDesignConsultations} from './design/consultation.js';
import {createExpertModels} from './design/expert-models.js';
export const inject=['webServer','tools'];
export const prefix='/api/cuebank-open';
const shape=(properties,required=[])=>({type:'object',properties,required,additionalProperties:false});
const string={type:'string'};
const time={type:'integer',minimum:0};
const projectId={...string,description:'使用 cuebank_read 的 list 返回的 projects[].id，或 cuebank_create_project 返回的 projectId。'};
const title={...string,minLength:1,maxLength:120};
const id={...string,description:'记录、批注或渲染结果 ID，取决于操作。'};
const expectedRevision={type:'integer',minimum:1,description:'只在项目仍为此版本时更新。'};
const startMs={...time,description:'项目时间轴起点（毫秒）。'};
const endMs={...time,description:'项目时间轴终点（毫秒）；等于起点即为单点。'};
const kind={...string,description:'由 Agent 自定的轨道名称；同名复用，无此轨道则创建。'};
const description={...string,description:'记录在项目中的描述。'};
const reference={...shape({
  image:{...string,description:'参考图片路径或链接。'},
  video:{...string,description:'参考视频路径或链接。'},
  startMs:{...time,description:'参考视频源起点（毫秒）。'},
  endMs:{...time,description:'参考视频源终点（毫秒）。'},
  audio:{...string,description:'参考音频路径或链接。'},
  audioStartMs:{...time,description:'参考音频源起点（毫秒）。'},
  audioEndMs:{...time,description:'参考音频源终点（毫秒）。'},
  code:{...string,description:'参考代码，仅保存，不执行。'},
  description:{...string,description:'参考说明。'},
}),description:'可选参考资料。每个字段可独立填写，与轨道名称无关。'};
const recordId={...string,description:'普通记录用 mark.id 或 marks[].id；项目渲染用 render.id 或 renders[].id。mode=record 按此 ID 回读内容和批注。'};
const referenceRecordIds={type:'array',items:string,description:'引用同项目普通记录或 segment 返回的 beats[].id、lowEnergy[].id，可跨区间。音频点只读。'};
const workPath={...string,description:'本机制作工程目录的绝对路径。保存时复制到项目，保留目录结构。'};
const attachFields={projectId,kind,startMs,endMs,description,reference,referenceRecordIds,workPath};
const attachRequired=['projectId','kind','startMs','endMs','description'];
const changes=shape({
  kind,startMs,endMs,description,
  referenceRecordIds:{...referenceRecordIds,description:'用 changes.referenceRecordIds 传入同项目记录的完整 ID 数组，替换整组引用。补引时传已有 ID 和新增 ID。省略时保留原引用，传 [] 清空。'},
  workPath:{anyOf:[workPath,{type:'null'}]},
  reference:{anyOf:[reference,{type:'null'}],description:'省略保留；对象替换；null 清除。'},
});
const lrc={...string,description:'手动导入带时间戳的 LRC 文本。'};
const isObject=value=>value!==null&&typeof value==='object'&&!Array.isArray(value);
function checkFields(args,allowed,required=[]) {
  if (!isObject(args)) throw new CuebankError('参数必须为对象');
  for (const key of Object.keys(args)) if (!allowed.includes(key)) throw new CuebankError(`此操作不接受 ${key}`);
  for (const key of required) if (!Object.hasOwn(args,key)||args[key]===undefined) throw new CuebankError(`此操作需要 ${key}`);
}
const unitCoord={type:'number',minimum:0,maximum:1};
const frameAnchor=shape({mediaKey:{...string,description:'对应视频的身份标识，由 Cuebank 预览界面提供；不要猜测。'},timeMs:{...time,description:'视频源时间（毫秒）；项目渲染从其视频开头计时。'},rect:shape({x:unitCoord,y:unitCoord,width:unitCoord,height:unitCoord},['x','y','width','height'])},['mediaKey','timeMs']);
const updates={
  'rename-project':{fields:['title'],run:(store,args)=>store.rename(args)},
  'edit-mark':{fields:['id','changes'],run:(store,args)=>{
    checkFields(args.changes,Object.keys(changes.properties));
    return store.edit(args);
  }},
  'remove-mark':{fields:['id'],run:(store,args)=>store.remove(args)},
  'import-lyrics':{fields:['lrc'],run:(store,args)=>store.lyrics(args)},
  'annotate':{fields:['recordId','description'],optional:['anchor'],run:(store,args)=>store.annotate(args)},
  'edit-annotation':{fields:['id'],optional:['description','anchor'],run:(store,args)=>store.editAnnotation(args)},
  'remove-annotation':{fields:['id'],run:(store,args)=>store.removeAnnotation(args)},
  'complete-annotation':{fields:['id'],run:(store,args)=>store.completeAnnotation(args)},
  'remove-render':{fields:['id'],run:(store,args)=>store.removeRender(args)},
};
const readFields={list:[],reference:['referenceId','modeId'],project:['projectId'],segment:['projectId','startMs','endMs','includeCode'],record:['projectId','recordId','includeCode']};
function readTrackOptions(args) {
  for(const key of ['excludeTracks','includeTracks'])if(args[key]!==undefined&&(!Array.isArray(args[key])||args[key].some(kind=>typeof kind!=='string')))throw new CuebankError(`${key} 须为轨道名数组`);
  if(args.excludeTracks!==undefined&&args.includeTracks!==undefined)throw new CuebankError('excludeTracks 与 includeTracks 不能同时使用');
  return {exclude:new Set(args.excludeTracks??[]),include:args.includeTracks===undefined?null:new Set(args.includeTracks)};
}
const keepTrack=(kind,{exclude,include})=>!exclude.has(kind)&&(!include||include.has(kind));
function summary(store,p,args={}) {
  const selection=readTrackOptions(args);
  const records=p.marks.filter(mark=>keepTrack(mark.kind,selection));
  const tracks=p.tracks.filter(track=>keepTrack(track.kind,selection));
  const audio=store.audio(p);
  return {projectId:p.id,title:p.title,revision:p.revision,durationMs:p.durationMs,updatedAt:p.updatedAt,tracks,
    ...(p.modeId?{modeId:p.modeId}:{}),
    records:records.map(({id,kind,startMs,endMs,description,referenceRecordIds})=>({recordId:id,kind,startMs,endMs,description,...(referenceRecordIds?{referenceRecordIds}:{})})),
    ...(audio?{audioName:p.audioName,audioPath:audio.file,audioDurationMs:p.audioDurationMs}:{}),
    counts:{lowEnergy:p.lowEnergy?.length??0,lyrics:p.lyrics.length,beats:p.beats.length,marks:records.length}};
}
const mutationResult=({project,...result})=>({projectId:project.id,revision:project.revision,title:project.title,durationMs:project.durationMs,tracks:project.tracks,...result});
async function defaultMode(modes) {
  if (!modes) return null;
  const mode=await modes.getDefault();
  if (!mode) throw new CuebankError('请先在 Cuebank 的「模式」页面设置默认模式。',409);
  return mode;
}
async function createProject(store,args,modes) {
  checkFields(args,['title','audioPath']);
  const mode=await defaultMode(modes);
  const input={...args,...(mode?{modeId:mode.id}:{})};
  return args.audioPath===undefined?store.createEmpty(input):store.createFromPath(input);
}
function attachMark(store,args) {
  checkFields(args,Object.keys(attachFields),attachRequired);
  if (args.reference!==undefined) checkFields(args.reference,Object.keys(reference.properties));
  return store.mark(args);
}
function updateProject(store,args) {
  const update=Object.hasOwn(updates,args.action)?updates[args.action]:null;
  if (!update) throw new CuebankError('修改操作无效');
  if (args.action==='edit-mark'&&Object.hasOwn(args,'referenceRecordIds')) {
    throw new CuebankError('编辑记录引用请将顶层的 referenceRecordIds 移到 changes.referenceRecordIds。');
  }
  checkFields(args,['projectId','action','expectedRevision',...update.fields,...(update.optional??[])],['projectId',...update.fields]);
  if (args.expectedRevision!==undefined && (!Number.isSafeInteger(args.expectedRevision)||args.expectedRevision<1)) throw new CuebankError('项目版本无效');
  return update.run(store,args);
}

const batchLimit=500;
const {projectId:ignoredProject,...markFields}=attachFields;
const updateFields={action:{type:'string',enum:Object.keys(updates),description:'rename-project 需 title；edit-mark 需 id、changes；remove-mark、complete-annotation、remove-render、remove-annotation 需 id；import-lyrics 需 lrc；annotate 需 recordId、description；edit-annotation 需 id 和 description 或 anchor。'},title,id,changes,lrc,recordId,description,anchor:{anyOf:[frameAnchor,{type:'null'}]}};
const markItem=shape({...markFields,key:{type:'string',minLength:1,maxLength:100,description:'可选的批内唯一名称，不带 $。后续项可用 $名称 引用。'},referenceRecordIds:{...referenceRecordIds,description:'可混用已有记录 ID 和本批前面项的 $key。'}},attachRequired.slice(1));
function writeSchema(fields,item) {
  return shape({projectId,expectedRevision,...fields,items:{type:'array',minItems:1,maxItems:batchLimit,items:item,description:'同项目按序执行，整批一次提交。与单条字段互斥；失败返回从 0 开始的项索引。'}},['projectId']);
}
function writeItems(store,args,attach) {
  if(!isObject(args))throw new CuebankError('参数必须为对象');
  const {projectId,expectedRevision,...body}=args;
  const single=!Object.hasOwn(body,'items');
  if(!single)checkFields(body,['items']);
  const items=single?[body]:body.items;
  if(!Array.isArray(items)||!items.length||items.length>batchLimit)throw new CuebankError(`items 需为 1–${batchLimit} 项的数组`);
  if(expectedRevision!==undefined&&(!Number.isSafeInteger(expectedRevision)||expectedRevision<1))throw new CuebankError('项目版本无效');
  const keys=new Map();
  return store.batch(projectId,expectedRevision,items,async (draft,item)=>{
    if(!isObject(item)||Object.hasOwn(item,'projectId')||Object.hasOwn(item,'expectedRevision'))throw new CuebankError('每项须为对象，项目和版本只在顶层指定');
    if(!attach)return updateProject(draft,{...item,projectId});
    const {key,...row}=item;
    if(key!==undefined&&(single||typeof key!=='string'||!key.trim()||key.startsWith('$')||key.length>100||keys.has(key)))throw new CuebankError('批内 key 无效或重复');
    if(Array.isArray(row.referenceRecordIds))row.referenceRecordIds=row.referenceRecordIds.map(id=>{
      if(typeof id!=='string'||!id.startsWith('$'))return id;
      if(!keys.has(id.slice(1)))throw new CuebankError(`未定义的前置引用 ${id}`);
      return keys.get(id.slice(1));
    });
    const result=await attachMark(draft,{...row,projectId});
    if(key!==undefined)keys.set(key,result.mark.id);
    return result;
  },single);
}

function deleteProject(store,args,design) {
  checkFields(args,['projectId','expectedRevision'],['projectId','expectedRevision']);
  if (!Number.isSafeInteger(args.expectedRevision)||args.expectedRevision<1) throw new CuebankError('项目版本无效');
  return design ? design.deleteProject(args) : store.deleteProject(args);
}

export function definitions(store,modes,design) {
  const writes=fn=>async args=>{await defaultMode(modes);return fn(args);};
  const workflowTools=modes?[{
    name:'cuebank_mode',description:'开始制作前读取制作端 Skill、参考代码副本路径与用途、旧版引擎入口和共享参考。modeId 可读取指定模式。设计咨询独立读取设计端 Skill。',
    parameters:shape({modeId:string}),
    execute:async ({modeId})=>{
      const mode=modeId?await modes.read(modeId):await defaultMode(modes);
      const directory=modes.modeDir(mode.id);
      const {designSkill,referenceCodes,...metadata}=mode;
      // Keep the file browser's listing out of the model context.
      if(referenceCodes?.length)metadata.referenceCodes=referenceCodes.map(({files,...entry})=>entry);
       return {...metadata,skill:injectedModeSkill(mode),directory,scriptsPath:path.join(directory,'scripts')};
    },
  },{
    name:'cuebank_create_mode',description:'创建 Cuebank 模式。制作 Skill 可用正文或本机文件。designAdvisors 定义模式的咨询席位及各自职责、轨道、Skill 和模型。referenceCodes 复制并持久化参考代码，enginePath 仅兼容旧版入口。',
    parameters:shape({title,skill:{...string,description:'UTF-8 Markdown 正文。'},skillPath:{...string,description:'本机制作端 Markdown 文件的绝对路径。'},enginePath:string,referenceCodes:{type:'array',maxItems:32,description:'把指定文件或目录复制进模式。只传用户明确指定的本机绝对路径及用途说明。',items:shape({sourcePath:{...string,minLength:1},description:{...string,minLength:1,maxLength:2000}},['sourcePath','description'])},tracks:{type:'array',items:shape({name:string,granularity:string,description:string},['name','granularity','description'])},reviewStandards:{type:'array',items:shape({name:string,description:string},['name','description'])},productionInjection:shape({trackNames:{type:'array',items:string},standardNames:{type:'array',items:string}},['trackNames','standardNames']),designAdvisors:{type:'array',maxItems:8,items:shape({description:string,tracks:{type:'array',items:string},skill:string,injectTrackNames:{type:'array',items:string},injectStandardNames:{type:'array',items:string},modelOverride:{oneOf:[{type:'null'},shape({provider:string,model:string},['provider','model'])]}},['description','tracks','skill'])}},['title']),
    execute:async ({title,skill,skillPath,enginePath,referenceCodes,tracks,reviewStandards,productionInjection,designAdvisors})=>{
      const mode=await modes.create({title,skillText:skill,skillPath,enginePath,referenceCodes,tracks,reviewStandards,productionInjection,designAdvisors});
      return {id:mode.id,title:mode.title};
    },
  }]:[];
  return [
    ...workflowTools,
    {name:'cuebank_create_project',description:'创建 Cuebank 项目，返回 projectId。创建空时间轴传 title，例如 {"title":"夏日 MV"}；导入本机音频传 audioPath。',
      parameters:{...shape({title:{...title,description:'项目名称；无音频时必填，有音频时默认使用文件名。'},audioPath:{...string,description:'可选。本机音频文件的绝对路径。'}}),anyOf:[{required:['title']},{required:['audioPath']}]},
      execute:async args=>summary(store,(await createProject(store,args,modes)).project)},
    {name:'cuebank_read',description:'工作流：mode=list 取得 projects[].id；按 ID 查询用 mode=record 并传 recordId；查询区间用 mode=segment 并传项目时间起止。mode=project 查看概要与人工轨，只给音频点总数。mode=segment 仅返回 [startMs,endMs) 内 beats[{id,timeMs,strong}]、lowEnergy[{id,timeMs,value}] 和 audioPath；仅查声音用 includeTracks:["音频"]，两类 ID 均可引用或用 record 查询。mode=project/segment 可传 includeTracks 仅读指定轨道，或 excludeTracks 跳过指定轨道（两者不可同时传）；它们返回的 marks/records 同样包含关联 ID。单条示例：{"mode":"record","projectId":"<项目ID>","recordId":"<mark.id>"}。',
      parameters:shape({mode:{type:'string',enum:Object.keys(readFields),description:'list：只传 mode；project：传 projectId；segment：传 projectId 和 startMs/endMs；record：传 projectId 和 recordId。'},projectId,startMs,endMs,recordId,referenceId:{...string,description:'mode=reference 必填，参考库条目 ID。'},modeId:{...string,description:'mode=reference 可选。省略时优先查默认模式，再查其他模式；出现同 ID 多份参考时可指定模式。'},includeCode:{type:'boolean',description:'读取 segment 或 record 时传 false 可省略参考代码。'},excludeTracks:{type:'array',items:kind,description:'仅 project/segment：按完整 kind 名称排除这些轨道的记录；不可与 includeTracks 同时使用。'},includeTracks:{type:'array',items:kind,description:'仅 project/segment：仅读这些完整 kind 名称对应轨道；不可与 excludeTracks 同时使用。'}},['mode']),
      execute:async args=>{
        if (!Object.hasOwn(readFields,args.mode)) throw new CuebankError('读取模式无效');
        const fields=readFields[args.mode];
        checkFields(args,['mode',...fields,...(['project','segment'].includes(args.mode)?['excludeTracks','includeTracks']:[])],fields.filter(key=>!['includeCode','modeId'].includes(key)));
        if(args.mode==='reference') {
          if(!modes)throw new CuebankError('参考库未启用',404);
          if(args.modeId)return readModeReference(modes,args.modeId,args.referenceId,true);
          const {defaultModeId,modes:available}=await modes.list();
          if(defaultModeId) {
            try {return await readModeReference(modes,defaultModeId,args.referenceId,true);}
            catch(error){if(error.status!==404)throw error;}
          }
          const matches=[];
          for(const mode of available) {
            if(mode.id===defaultModeId)continue;
            const detail=await modes.read(mode.id);
            if(detail.references.some(row=>row.id===args.referenceId))matches.push(mode.id);
          }
          if(!matches.length)throw new CuebankError('找不到此参考',404);
          if(matches.length>1)throw new CuebankError('多个模式包含该参考 ID，请指定 modeId',409);
          return readModeReference(modes,matches[0],args.referenceId,true);
        }
        if (args.mode==='list') return {projects:await store.list()};
        if(['project','segment'].includes(args.mode))readTrackOptions(args);
        const project=await store.read(args.projectId);
        if (args.mode==='record') {
          const result=readRecord(project,args);
          if(result.render&&!result.render.archived)result.render={...result.render,videoPath:store.renderMedia(project,result.render.id).file};
          return result;
        }
        if (args.mode==='project') return {...summary(store,project,args),directory:await store.projectDir(project.id)};
        const audio=store.audio(project);
        const value=segment(project,args);
        const selection=readTrackOptions(args);
        const marks=value.marks.filter(mark=>keepTrack(mark.kind,selection));
        // Built-in audio is a single lane, not an editable track. Legacy filter names still work.
        const audioOn=!selection.exclude.has('音频');
        const wanted=k=>audioOn&&!selection.exclude.has(k)&&(!selection.include||selection.include.has('音频')||selection.include.has(k));
        if(!wanted('节拍'))value.beats=[];
        if(!wanted('低频能量'))value.lowEnergy=[];
        const visibleIds=new Set([...marks,...value.renders,...value.beats,...value.lowEnergy].map(row=>row.id));
        if(selection.include?.size&&[...selection.include].every(k=>['音频','节拍','低频能量'].includes(k))) {
          const {projectId,revision,startMs,endMs,beats,lowEnergy}=value;
          return {projectId,revision,startMs,endMs,beats,lowEnergy,...(audio?{audioPath:audio.file}:{})};
        }
        return {...value,tracks:project.tracks.filter(track=>keepTrack(track.kind,selection)), marks,annotations:value.annotations.filter(note=>visibleIds.has(note.recordId)),renders:value.renders.map(row=>({...row,videoPath:store.renderMedia(project,row.id).file})),...(audio?{audioPath:audio.file,audioDurationMs:project.audioDurationMs}:{})};
      }},
    {name:'cuebank_attach',description:'新增记录。传 projectId 和 items 数组，每项含 kind、startMs、endMs、description，可用 $key 引用前项，按序返回 results[].id 和可选 key。单条也可直接传上述四字段，返回 mark.id。',
      parameters:writeSchema(markFields,markItem),
      execute:writes(async args=>mutationResult(await writeItems(store,args,true)))},
    {name:'cuebank_submit_render',description:'探测本机成片并复制到项目；按实际时长保存渲染结果。允许完整覆盖旧结果，不允许部分重叠。',
      parameters:shape({projectId,startMs,videoPath:{...string,description:'本机视频绝对路径。'},expectedRevision},['projectId','startMs','videoPath']),
      execute:async args=>{
        checkFields(args,['projectId','startMs','videoPath','expectedRevision'],['projectId','startMs','videoPath']);
        await defaultMode(modes);
        const result=await store.submitRender(args);
        return {...mutationResult(result),render:{...result.render,videoPath:store.renderMedia(result.project,result.render.id).file}};
      }},
    {name:'cuebank_delete_project',description:'仅在用户明确要求删除指定项目时调用。按项目 ID 将项目移入本机回收目录，同步永久删除本项目的设计咨询会话，并清理未被其他咨询引用的送审图片。外部参考文件不受影响。',
      parameters:shape({projectId,expectedRevision:{...expectedRevision,description:'必填。先用 cuebank_read(mode=project) 读取目标项目的 revision。'}},['projectId','expectedRevision']),
      execute:async args=>deleteProject(store,args,design)},
    {name:'cuebank_update',description:'修改项目、记录、批注、渲染或歌词。传 projectId 和 items 数组，每项指定 action 和对应参数，可混合操作，按序返回 results。单条仍可在顶层传 action 和对应参数。',
      parameters:writeSchema(updateFields,shape(updateFields,['action'])),
      execute:async args=>mutationResult(await writeItems(store,args,false))},
  ];
}

async function body(req,limit) {
  if (Number(req.headers['content-length'])>limit) { req.resume(); throw new CuebankError('请求过大',413); }
  const chunks=[]; let total=0;
  for await (const chunk of req.iterator({destroyOnReturn:false})) {
    total+=chunk.length;
    if (total>limit) { req.resume(); throw new CuebankError('请求过大',413); }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks,total);
}
async function readJson(req) {
  const bytes=await body(req,4*1024*1024);
  let args;
  try { args=JSON.parse(bytes.toString('utf8')); } catch { throw new CuebankError('JSON 请求无效'); }
  if (!isObject(args)) throw new CuebankError('JSON 请求必须为对象');
  return args;
}
async function streamMedia(req,res,{file,type,handle,size,data}) {
  size ??= data?.byteLength ?? (await stat(file)).size;
  let start=0,end=size-1;
  res.setHeader('Accept-Ranges','bytes');
  if (req.headers.range) {
    const m=/^bytes=(\d*)-(\d*)$/.exec(req.headers.range);
    if (m?.[1]) { start=Number(m[1]); if (m[2]) end=Math.min(Number(m[2]),end); }
    if (m&&!m[1]&&m[2]) start=Math.max(0,size-Number(m[2]));
    if (!m||(!m[1]&&!m[2])||!Number.isSafeInteger(start)||!Number.isSafeInteger(end)||start>end||start>=size) {
      res.statusCode=416;res.setHeader('Content-Range',`bytes */${size}`);res.end();return;
    }
    res.statusCode=206;res.setHeader('Content-Range',`bytes ${start}-${end}/${size}`);
  }
  res.setHeader('Content-Type',type);
  res.setHeader('Content-Length',end-start+1);
  if (req.method==='HEAD') return res.end();
  if(data)return res.end(data.subarray(start,end+1));
  const options={start,end};
  await pipeline(handle?handle.createReadStream({...options,autoClose:false}):createReadStream(file,options),res);
}

const videoTypes=RENDER_TYPES;
const imageTypes={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif'};
const isLocalPath=file=>typeof file==='string'&&(process.platform==='win32'
  ? /^[a-z]:[\\/][^:\0]*$/i.test(file)
  : path.isAbsolute(file)&&!file.startsWith('//')&&!file.includes('\0'));
function matchesMedia(type,header,n) {
  if (type==='image/png') return n>=8&&header.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'));
  if (type==='image/jpeg') return n>=3&&header.subarray(0,3).equals(Buffer.from('ffd8ff','hex'));
  if (type==='image/gif') return n>=6&&/^GIF8[79]a$/.test(header.toString('ascii',0,6));
  if (type==='image/webp') return n>=12&&header.toString('ascii',0,4)==='RIFF'&&header.toString('ascii',8,12)==='WEBP';
  if (type==='video/webm') return n>=4&&header.readUInt32BE(0)===0x1a45dfa3;
  return n>=12&&header.toString('ascii',4,8)==='ftyp';
}
async function readModeReference(modes,modeId,referenceId,forAgent=false) {
  const {reference,timeline}=await modes.readReference(modeId,referenceId);
  const project={...timeline,id:referenceId,title:reference.title,revision:reference.origin?.revision??1,
    durationMs:reference.durationMs,marks:timeline.marks??[],tracks:timeline.tracks??[],renders:timeline.renders??[],
    annotations:timeline.annotations??[],lyrics:timeline.lyrics??[],beats:timeline.beats??[],lowEnergy:timeline.lowEnergy??[],waveform:timeline.waveform??[],
    ...(reference.audioPath?{audioName:path.basename(reference.audioPath),audioDurationMs:reference.audioDurationMs??reference.durationMs}:{})};
  return {reference,project,...(forAgent?{directory:modes.referenceDir(modeId,referenceId)}:{})};
}
async function withReference(req,store,url,field,consume,modes) {
  if (req.headers['sec-fetch-site']&&req.headers['sec-fetch-site']!=='same-origin') throw new CuebankError('项目媒体仅允许在 Cuebank 内访问',403);
  const id=url.searchParams.get('id'),modeId=url.searchParams.get('modeId');
  if(modeId&&!modes)throw new CuebankError('参考库未启用',404);
  const project=modeId?(await readModeReference(modes,modeId,id)).project:await store.read(id);
  const reference=project.marks.find(m=>m.id===url.searchParams.get('mark'))?.reference;
  const saved=reference?.[field];
  if (!saved) throw new CuebankError('此记录没有对应的参考媒体',404);
  const file=modeId?await modes.resolveReferencePath(modeId,id,saved):await store.resolveReferencePath(project,saved);
  const types=field==='image'?imageTypes:field==='audio'?AUDIO_TYPES:videoTypes;
  const mediaType=name=>types[path.extname(name).toLowerCase()];
  if (!isLocalPath(file)||!mediaType(file)) throw new CuebankError('不是可预览的本机媒体文件',415);
  let handle;
  try {
    const source=await realpath(file);
    const type=mediaType(source);
    if (!isLocalPath(source)||!type||!(await stat(source)).isFile()) throw new CuebankError('不是可预览的本机媒体文件',415);
    handle=await open(source,constants.O_RDONLY|constants.O_NONBLOCK|(constants.O_NOFOLLOW??0));
    const info=await handle.stat();
    const header=Buffer.alloc(12);
    if (!info.isFile()||info.size===0||(field!=='audio'&&!matchesMedia(type,header,(await handle.read(header,0,header.length,0)).bytesRead))) throw new CuebankError('参考媒体内容与格式不匹配',415);
    return await consume({source,info,handle,type,range:reference});
  } catch(error) {
    if (error.code==='ENOENT') throw new CuebankError('本机参考媒体已移动或不存在',404);
    if (['EACCES','EPERM'].includes(error.code)) throw new CuebankError('无法读取本机参考媒体',403);
    throw error;
  } finally { await handle?.close(); }
}

function encodeLrc(rows,durationMs) {
  const timestamp=ms=>`[${String(Math.floor(ms/60000)).padStart(2,'0')}:${String(Math.floor(ms/1000)%60).padStart(2,'0')}.${String(ms%1000).padStart(3,'0')}]`;
  return rows.flatMap(({startMs,endMs,text},index)=>[
    ...text.split('\n').map(line=>timestamp(startMs)+line),
    ...(endMs<(rows[index+1]?.startMs??durationMs)?[timestamp(endMs)]:[]),
  ]).join('\r\n')+'\r\n';
}

export function handler(store,getOrigin,modes,design,expertModels) {
  const previews=new ReferencePreviewCache(store.root);
  return async (req,res)=>{
    const send=(status,value)=>{res.statusCode=status;res.setHeader('Content-Type','application/json; charset=utf-8');res.end(JSON.stringify(value));};
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    try {
      const origin=new URL(getOrigin());
      if (!['127.0.0.1','::1','::ffff:127.0.0.1'].includes(req.socket.remoteAddress)||req.headers.host!==origin.host||(req.headers.origin&&req.headers.origin!==origin.origin)) throw new CuebankError('Cuebank 仅允许本机同源访问',403);
      const url=new URL(req.url,origin);
      if (!url.pathname.startsWith(prefix+'/')) throw new CuebankError('未知资源',404);
      const op=url.pathname.slice(prefix.length+1);
      const entityId=url.searchParams.get('id'),modeId=url.searchParams.get('modeId');
      const readProject=()=>store.read(entityId);
      const readReferenceTimeline=()=>readModeReference(modes,modeId,entityId);
      if(modeId&&!modes)throw new CuebankError('模式参考库未启用',404);
      if (req.method==='GET'||req.method==='HEAD') {
        if(op==='project-timeline.png'){
          const png=await readFile(new URL('./assets/project-timeline.png',import.meta.url));
          res.setHeader('Content-Type','image/png');
          res.setHeader('Content-Length',png.length);
          res.setHeader('Cache-Control','private, max-age=3600');
          return res.end(req.method==='HEAD'?undefined:png);
        }
        if(design&&(op==='design-media'||op==='design-trace-media'||op==='design-audio')) {
          const readIndex=key=>{
            const value=url.searchParams.get(key);
            return value!==null&&/^\d+$/.test(value)?Number(value):NaN;
          };
          const consultationId=url.searchParams.get('consultationId');
          if(op==='design-audio')return await streamMedia(req,res,await design.audio(entityId,consultationId,readIndex('index')));
           const image=op==='design-media'?await design.media(entityId,consultationId,readIndex('index')):
            await design.traceMedia(entityId,consultationId,{eventIndex:readIndex('eventIndex'),messageIndex:readIndex('messageIndex'),blockIndex:readIndex('blockIndex')});
          res.setHeader('Content-Type',image.type);
          res.setHeader('Content-Length',image.data.byteLength);
          return res.end(req.method==='HEAD'?undefined:image.data);
        }
        if(design&&req.method==='GET') {
          if(op==='design-settings')return send(200,await design.settings());
          if(op==='design-providers'&&expertModels)return send(200,{providers:await expertModels.listProviders(),catalog:await expertModels.catalog?.()});
          if(op==='design-trace-native')return send(200,await design.nativeTrajectory(entityId,url.searchParams.get('consultationId')));
          if(op==='design-consultations')return send(200,await design.history(entityId,{before:url.searchParams.get('before')??undefined,advisorId:url.searchParams.get('advisorId')??undefined}));
          if(op==='design-trajectory')return send(200,await design.trajectory(entityId,url.searchParams.get('consultationId')));
        }
        if (req.method==='GET'&&op==='annotation-media') return send(200,await store.annotationMedia(await readProject(),url.searchParams.get('recordId')));
        if (modes&&req.method==='GET') {
          if(op==='modes')return send(200,await modes.list());
          if(op==='mode') {
            const row=await modes.read(entityId);
             const {skill:sourceSkill,designSkill:designSource,...mode}=row;
            const view=modeSkillViews(row); return send(200,{mode:{...mode,...view},...view});
          }
          if(op==='mode-reference')return send(200,await readReferenceTimeline());
          if(op==='export-project'||op==='export-mode') {
            const archive=op==='export-project'?await store.withProjectLock(entityId,async()=>{
              await store.ensurePortable(entityId);
              return exportArchive(store.dir(entityId));
            }):await modes.exportArchive(entityId);
            try {
              res.setHeader('Content-Disposition',`attachment; filename="cuebank-${op.slice(7)}-${entityId}.zip"`);
              return await streamMedia(req,res,{file:archive.path,size:archive.size,type:'application/zip'});
            } finally {await archive.cleanup();}
          }
        }
        if(op==='reference-timeline-audio'&&modes) {
          const {reference}=await readReferenceTimeline();
          if(!reference.audioPath)throw new CuebankError('此参考没有音频',404);
          return await streamMedia(req,res,{file:await modes.resolveReferencePath(modeId,entityId,reference.audioPath),type:'audio/wav'});
        }
        if (op==='render-video') {
          const renderId=url.searchParams.get('render');
          if(!modeId)return await streamMedia(req,res,store.renderMedia(await readProject(),renderId));
          const {project}=await readReferenceTimeline();
          const render=project.renders.find(row=>row.id===renderId);
          if(!render?.path)throw new CuebankError('找不到参考成片',404);
          const file=await modes.resolveReferencePath(modeId,entityId,render.path);
          return await streamMedia(req,res,{file,type:RENDER_TYPES[path.extname(file).toLowerCase()]??'application/octet-stream'});
        }
        if (op==='audio') {
          const media=store.audio(await readProject());
          if (!media) throw new CuebankError('此项目没有音频',404);
          return await streamMedia(req,res,media);
        }
        if (['reference-image','reference-video','reference-audio','reference-preview-video'].includes(op)) {
          const field=op==='reference-image'?'image':op==='reference-audio'?'audio':'video';
          return await withReference(req,store,url,field,async ({source,info,handle,type,range})=>{
            if (op!=='reference-preview-video') return await streamMedia(req,res,{handle,type,size:info.size});
            const key=url.searchParams.get('key');
            if (!hasPreviewRange(range)||key!==previews.key(source,info,range)) throw new CuebankError('预览已失效，请重新准备',404);
            const clip=await open(previews.file(key),constants.O_RDONLY|constants.O_NONBLOCK|(constants.O_NOFOLLOW??0));
            try {
              const cacheInfo=await clip.stat();
              if (!cacheInfo.isFile()||!cacheInfo.size) throw new CuebankError('预览缓存不可用，请重试',404);
              return await streamMedia(req,res,{handle:clip,type:'video/mp4',size:cacheInfo.size});
            } finally { await clip.close(); }
          },modes);
        }
        if (req.method==='GET'&&op==='projects') return send(200,{projects:await store.list()});
        if (req.method==='GET'&&op==='project-groups') return send(200,await store.projectGroups());
        if (req.method==='GET'&&op==='project') {
          const project=await readProject();
          // Background refresh should not resend both dense point series every three seconds.
          return send(200,url.searchParams.get('knownRevision')===String(project.revision)
            ? {unchanged:true,revision:project.revision} : {project});
        }
        if (op==='lrc') {
          const project=await readProject();
          if (!project.lyrics.length) throw new CuebankError('没有已导入的 LRC 歌词',404);
          const content=encodeLrc(project.lyrics,project.audioDurationMs??project.durationMs);
          res.setHeader('Content-Type','text/plain; charset=utf-8');
          res.setHeader('Content-Disposition','attachment; filename="lyrics.lrc"');
          res.setHeader('Content-Length',Buffer.byteLength(content));
          return res.end(req.method==='HEAD'?undefined:content);
        }
        throw new CuebankError('未知资源',404);
      }
      if (req.method!=='POST') throw new CuebankError('不支持的方法',405);
      if (req.headers['x-cuebank']!=='1') throw new CuebankError('缺少本机 Cuebank 请求标识',403);
      if (op==='reference-preview') {
        req.resume();
        return await withReference(req,store,url,'video',async ({source,info,range})=>{
          if (!hasPreviewRange(range)) throw new CuebankError('未保存参考视频区间',422);
          const key=await previews.prepare(source,info,range);
          const params=new URLSearchParams({id:url.searchParams.get('id'),mark:url.searchParams.get('mark'),key});
          if(modeId)params.set('modeId',modeId);
          return send(200,{src:prefix+'/reference-preview-video?'+params});
        },modes);
      }
      const type=req.headers['content-type']?.split(';',1)[0].toLowerCase();
      if(modes&&['import-project','import-mode'].includes(op)) {
        if(!['application/zip','application/octet-stream','application/x-zip-compressed'].includes(type))throw new CuebankError('请选择 ZIP 文件',415);
        const mode=op==='import-project'?await defaultMode(modes):null;
        await mkdir(store.root,{recursive:true});
        const staged=await importArchive(req,{tempRoot:store.root});
        try {
          const result=mode?await store.importDirectory(staged.directory,{modeId:mode.id}):{mode:await modes.importDirectory(staged.directory)};
          return send(201,result);
        } finally {await staged.cleanup();}
      }
      if (op==='audio-track') {
        if (type!=='application/octet-stream') throw new CuebankError('请发送音频原始字节',415);
        const revision=url.searchParams.get('expectedRevision');
        try { return send(200,await store.addAudio({projectId:url.searchParams.get('id'),filename:url.searchParams.get('filename'),source:()=>body(req,MAX_AUDIO),expectedRevision:revision===null?undefined:Number(revision)})); }
        catch(error) { req.resume(); throw error; }
      }
      if (op==='projects'&&type==='application/octet-stream') {
        try {
          const mode=await defaultMode(modes);
          return send(201,await store.create(url.searchParams.get('filename'),url.searchParams.get('title'),()=>body(req,MAX_AUDIO),{modeId:mode?.id}));
        }
        catch(error) { req.resume(); throw error; }
      }
      if(expertModels&&op==='design-provider-models') {
        if(type!=='application/json')throw new CuebankError('请发送 JSON 请求',415);
        const args=await readJson(req);
        checkFields(args,['baseUrl','key','id'],['baseUrl']);
        return send(200,{models:await expertModels.discoverModels(args)});
      }
      if(expertModels&&op==='design-providers') {
        if(type!=='application/json')throw new CuebankError('请发送 JSON 请求',415);
        const args=await readJson(req);
        if(args?.action==='test') {
           checkFields(args,['action','id','baseUrl','apiKey','model','audioProtocol'],['baseUrl','model']);
           const {action,...draft}=args;
           return send(200,await expertModels.testModel(draft));
         } else if(args?.action==='save') {
          checkFields(args,['action','id','newProviderId','label','baseUrl','apiKey','models','audioProtocol'],['label','baseUrl','models']);
          const {action,...provider}=args;
          await expertModels.saveProvider(provider);
        } else if(args?.action==='delete') {
          checkFields(args,['action','id'],['id']);
          await expertModels.deleteProvider({id:args.id});
        } else throw new CuebankError('未知的模型供应商操作');
        return send(200,{providers:await expertModels.listProviders()});
      }
      if(design&&op==='design-settings')throw new CuebankError('咨询席位已迁移至模式设置。',410);
       const action=op==='lyrics'?'import-lyrics':op;
      if (!['projects','mark','delete-project','project-groups',...(modes?['modes','update-mode','default-mode','delete-mode','mode-reference','delete-mode-reference']:[]),'repair-project-media'].includes(op)&&!Object.hasOwn(updates,action)) throw new CuebankError('未知资源',404);
      if (type!=='application/json') throw new CuebankError('请发送 JSON 请求',415);
      const args=await readJson(req);
      if (op==='projects') {
        checkFields(args,['title'],['title']);
        const mode=await defaultMode(modes);
        return send(201,await store.createEmpty({...args,modeId:mode?.id}));
      }
      if (op==='modes'||op==='update-mode') {
         const create=op==='modes', key=create?'title':'modeId';
         checkFields(args,[key,...(create?[]:['title']),'skill','skillPath','designSkill','designSkillPath','enginePath','referenceCodes','tracks','reviewStandards','productionInjection','designAdvisors'],[key]);
         const {skill,modeId,designSkill,designSkillPath,...input}=args;
          if(designSkill!==undefined)input.designSkill=designSkill;
          if(designSkillPath!==undefined)input.designSkillPath=designSkillPath;
         const row=await (create?modes.create({...input,skillText:skill}):modes.update(modeId,{...input,skillText:skill}));
         return send(create?201:200,{mode:{...row,...modeSkillViews(row)}});
       }
       if (op==='default-mode'||op==='delete-mode') {
        checkFields(args,['modeId'],['modeId']);
        return send(200,await (op==='default-mode'?modes.setDefault(args.modeId):modes.delete(args.modeId)));
      }
      if (op==='delete-mode-reference') {
        checkFields(args,['modeId','referenceId'],['modeId','referenceId']);
        return send(200,await modes.deleteReference(args.modeId,args.referenceId));
      }
      if (op==='mode-reference') {
        checkFields(args,['modeId','projectId','startMs','endMs','tags','description','expectedRevision'],['modeId','projectId','startMs','endMs','tags','description']);
        const project=await store.checkedProject(args.projectId,args.expectedRevision);
        if(!store.audio(project)&&project.marks.filter(mark=>mark.kind==='音频'&&store.fullAudioRecord(mark)).length===1) {
          const repaired=await store.repairProjectMedia(project.id,undefined,project.revision);
          args.expectedRevision=repaired.project.revision;
        }
        const {reference}=await modes.capture(store,args);
        return send(201,await readModeReference(modes,args.modeId,reference.id));
      }
      if (op==='repair-project-media') {
        checkFields(args,['projectId','recordId','expectedRevision'],['projectId','expectedRevision']);
        return send(200,await store.repairProjectMedia(args.projectId,args.recordId,args.expectedRevision));
      }
      if (op==='mark') {await defaultMode(modes);return send(200,await attachMark(store,args));}
      if (op==='delete-project') return send(200,await deleteProject(store,args,design));
      if (op==='project-groups') {
        const fields={create:['title'],rename:['groupId','title'],delete:['groupId'],move:['projectId','groupId']};
        if (!Object.hasOwn(fields,args.action)) throw new CuebankError('未知分组操作');
        checkFields(args,['action',...fields[args.action]],fields[args.action]);
        return send(200,await store.changeProjectGroups(args));
      }
      checkFields(args,['projectId','expectedRevision',...updates[action].fields,...(updates[action].optional??[])]);
      return send(200,await updateProject(store,{...args,action}));
    } catch(error) {
      if (!res.headersSent&&!res.destroyed) {
        const publicError=error instanceof CuebankError||(/^[A-Z_]*EXPERT_[A-Z_]+$/.test(error.code??'')&&[400,404,409,422,503].includes(error.status));
        const status=publicError?error.status:(error.code==='ARCHIVE_LIMIT'?413:error.code==='INVALID_ARCHIVE'?400:500);
        req.resume();
        send(status,{error:status===500?'Cuebank 处理失败，请检查本机文件和分析依赖。':error.message,
          ...(publicError&&typeof error.code==='string'?{code:error.code}:{})});
      }
      else if (!res.destroyed) res.destroy();
    }
  };
}

export function withJsonToolResult(tool) {
  return {
    ...tool,
    async execute(...args) {
      // Match the HTTP response shape before DSH validates the tool result.
      const result = await tool.execute(...args);
      return JSON.parse(JSON.stringify(result));
    },
  };
}

export function designConsultationTool(design) {
  const mediaPaths=description=>({type:'array',items:{type:'string',minLength:1,maxLength:4096},description});
  return {
    name:'cuebank_consult_design',
    description:'设计咨询：info 查询席位、用户描述、能力与限制；按用户描述的职责选人；discuss 和可选的 final_review 都必须显式提供 targetAdvisorIds，即使只有一个席位。final_review 还需 expectedRevision 和 productionApproved=true，结果仅针对所选席位，不是全项目定稿门槛。音频只通过 audio 显式发送，轨道音频仅提供路径和区间。不要在席位间转发原始意见。',
    parameters:shape({projectId,action:{type:'string',enum:['info','discuss','final_review']},text:{type:'string',minLength:1,maxLength:20000},targetAdvisorIds:{type:'array',items:string,minItems:1,maxItems:8},expectedRevision:{type:'integer',minimum:1},productionApproved:{type:'boolean'},images:mediaPaths('项目内图片路径'),audio:mediaPaths('仅显式发送：项目内 WAV/MP3，每次咨询的音频合计不超过 10 秒（不是每段各 10 秒），最多 8 个，合计不超过 10 MiB；供应商可能更严格。')},['projectId']),
    output:{schema:{type:'object'},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
    async execute(args,execution) {
      checkFields(args,['projectId','action','text','images','audio','targetAdvisorIds','expectedRevision','productionApproved'],['projectId']);
      if(args.action==='info') { checkFields(args,['action','projectId'],['projectId']); return design.info(args.projectId); }
      return design.consult(args,{signal:execution?.signal});
    },
  };
}

function registerCuebankSkills(ctx) {
  for (const name of ['cuebank-video-workflow','create-cuebank-mode']) {
    const skillPath=fileURLToPath(new URL(`../skills/${name}/SKILL.md`,import.meta.url));
    const document=readFileSync(skillPath,'utf8');
    const match=/^---\r?\nname: ([^\r\n]+)\r?\ndescription: ([^\r\n]+)\r?\n---\r?\n([\s\S]+)$/.exec(document);
    if (!match||match[1]!==name) throw new Error(`无效的 Cuebank Skill ${name}`);
    ctx.effect(()=>ctx.skills.register({name,description:match[2],content:match[3].trim(),source:'runtime',path:skillPath,
      resourceBase:{kind:'directory',path:path.dirname(skillPath)}}));
  }
}

export function apply(ctx,config={}) {
  ctx.inject?.(['skills'],registerCuebankSkills);
  const root=config.dataDir||process.env.DSH_CUEBANK_OPEN_DATA_DIR||path.join(homedir(),'.dsh-cuebank-open');
  const runtime=createCuebank(root,()=>ctx.webServer.getOrigin());
  ctx.effect(()=>()=>{void runtime.close();});
  ctx.effect(()=>ctx.webServer.register({kind:'prefix',path:prefix,handler:runtime.handler}));
  for (const tool of runtime.tools) ctx.effect(()=>ctx.tools.register(tool));
}

export function createCuebank(root,getOrigin) {
  const store=new CuebankStore(root);
  const modes=new CuebankModes(root);
  const expertModels=createExpertModels({directory:path.join(root,'expert-models')});
  const design=createDesignConsultations({store,modes,
    createRuntime(options) {
      const runtime=import('./design/expert-runtime.js').then(({createExpertRuntime})=>createExpertRuntime({...options,
        llm:{resolveModelInfo:async (...args)=>(await expertModels.services()).llm.resolveModelInfo(...args),
          async *stream(...args){yield* (await expertModels.services()).llm.stream(...args);}},
        attachments:{saveImages:async (...args)=>(await expertModels.services()).attachments.saveImages(...args),
          readImage:async (...args)=>(await expertModels.services()).attachments.readImage(...args)},
      }));
      return {
        ask:async args=>(await runtime).ask(args),
        history:async args=>(await runtime).history(args),
        trajectory:async args=>(await runtime).trajectory(args),
        readNativeTrajectory:async args=>(await runtime).readNativeTrajectory(args),
        media:async args=>(await runtime).media(args),
        audio:async args=>(await runtime).audio(args),
        traceMedia:async args=>(await runtime).traceMedia(args),
        async close() {
          const instance=await runtime;
          if(instance.close)await instance.close();
          else await instance.dispose?.();
        },
      };
    },
    modeManaged:true,
    listModels:()=>expertModels.listModels(),
    resolveModel:(route,signal)=>expertModels.resolveModel(route,signal),
  });
  const tools=[designConsultationTool(design),...definitions(store,modes,design).map(tool=>({
    ...withJsonToolResult(tool),
    output:{schema:{type:'object'},render:(_args,value)=>[{type:'text',text:JSON.stringify(value)}]},
  }))];
  return {tools,handler:handler(store,getOrigin,modes,design,expertModels),
    close:()=>design.close().finally(()=>expertModels.close())};
}
