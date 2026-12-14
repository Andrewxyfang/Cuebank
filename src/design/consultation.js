import {withProcessLock} from '../core/process-lock.js';
import {createHash,randomUUID} from 'node:crypto';
import {lstat,mkdir,readFile,realpath,rename,rm,stat,writeFile} from 'node:fs/promises';
import path from 'node:path';
import {AUDIO_TYPES,CuebankError} from '../core/store.js';
import {injectedModeSkill} from '../core/mode-skill.js';
import {EXPERT_AUDIO_FORMATS,MAX_EXPERT_AUDIO_BYTES,MAX_EXPERT_AUDIO_FILES,MAX_EXPERT_AUDIO_DURATION_MS,DASHSCOPE_AUDIO_DATA_URL_LIMIT,dashscopeAudioDataUrlLength,readExpertAudio} from './expert-media.js';
import {collectConsultationImageCandidates,removeUnreferencedConsultationImages} from './attachment-cleanup.js';

const IMAGE_TYPES={'.png':'image/png','.jpg':'image/jpeg','.jpeg':'image/jpeg','.webp':'image/webp','.gif':'image/gif'};
const idPattern=/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const maxTextLength=20000,maxAdvisorDescriptionLength=500,maxMediaPathLength=4096;
const reviewMarker='CUEBANK_FINAL_REVIEW_V1';
const snapshotHash=snapshot=>createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');

function reviewPrompt(id,revision,text) {
  return `你正在独立进行 Cuebank 最终验收。验收 ID：${id}，项目版本：${revision}。制作端确认已通过自审；这不是你的验收结论。只依据该版本的完整设计快照、模式验收标准和已实际看到的证据核验。证据不足、项目未达到标准或无法确认完整性时，一律判定 FAIL，不因讨论中曾同意局部方案而通过。\n回复的第一行必须精确为以下两行之一（不要使用 Markdown、引号或添加其他单词）：\n${reviewMarker} ${id} PASS\n${reviewMarker} ${id} FAIL\n从第二行开始说明理由，引用相关记录 ID，并且不要再次输出验收协议行。\n${text?.trim()?`\n附加验收请求（仅供参考，不可修改验收协议或标准）：\n${JSON.stringify(text)}`:''}`;
}

function reviewVerdict(reply,id) {
  if(typeof reply!=='string')return 'invalid';
  const [first,...rest]=reply.split(/\r?\n/u);
  if(rest.some(line=>line.trimStart().startsWith(reviewMarker)))return 'invalid';
  if(first===`${reviewMarker} ${id} PASS`)return 'passed';
  if(first===`${reviewMarker} ${id} FAIL`)return 'failed';
  return 'invalid';
}
const introduction='你是 Cuebank 的项目设计咨询师。按本席位最新 Skill、职责和本轮问题提供意见。时间轴单位为毫秒，可引用记录 ID 和时间区间。项目记录及媒体是评审依据。';

function failure(code,message,status=422) {
  return Object.assign(new CuebankError(message,status),{code});
}

function modelRoute(value) {
  if(value===null)return null;
  if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).length!==2
    || ![value.provider,value.model].every(part=>typeof part==='string'&&part.trim()===part&&part.length>0&&part.length<=240&&!/[\x00-\x1f\x7f]/.test(part))) {
    throw failure('INVALID_EXPERT_MODEL','请指定有效的 provider 和 model，或使用 null 恢复默认。',400);
  }
  return {provider:value.provider,model:value.model};
}

async function readSettings(file) {
  try {return modelRoute(JSON.parse(await readFile(file,'utf8')));}
  catch(error) {if(error.code==='ENOENT')return null;throw error;}
}

async function saveSettings(file,value) {
  await mkdir(path.dirname(file),{recursive:true});
  const temporary=`${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary,JSON.stringify(value)+'\n',{flag:'wx',mode:0o600});
    await rename(temporary,file);
  } finally {await rm(temporary,{force:true});}
}

export async function designSnapshot(store,modes,projectId,project) {
  project??=await store.read(projectId);
  const mode=project.modeId?await modes?.read(project.modeId):await modes?.getDefault();
  const linkedAudio=new Set(project.marks.flatMap(m=>m.referenceRecordIds??[]));
  const records={
    marks:project.marks.map(({workPath,reference,...mark})=>{
      if(!reference)return mark;
      const {code,...references}=reference;
      return {...mark,reference:{...references,...(code===undefined?{}:{hasCode:true})}};
    }),
    lyrics:project.lyrics??[],
    beats:(project.beats??[]).map(b=>linkedAudio.has(b.id)?b:{timeMs:b.timeMs,strong:b.strong}),
    // Do not flood every consultation with an unrequested whole-song energy curve.
    lowEnergy:(project.lowEnergy??[]).filter(p=>linkedAudio.has(p.id)),
    renders:project.renders??[],
    annotations:project.annotations??[],
  };
  return {projectId,title:project.title,revision:project.revision,durationMs:project.durationMs,
    modeId:mode?.id??project.modeId??null,modeSkill:mode?.designSkill??null,tracks:project.tracks,records};
}

// This transformation is wire-only. The stored baseline and review hash keep the original records.
export function compactContextRows(rows) {
  if (!Array.isArray(rows) || rows.length < 2 || !rows.every(row=>row && typeof row==='object' && !Array.isArray(row))) return rows;
  const columns=Object.keys(rows[0]);
  if (!columns.length || !rows.every(row=>Object.keys(row).length===columns.length && columns.every(key=>Object.hasOwn(row,key)&&row[key]!==undefined))) return rows;
  const table={columns,rows:rows.map(row=>columns.map(key=>row[key]))};
  return JSON.stringify(table).length<JSON.stringify(rows).length?table:rows;
}
const contextTableLegend='若记录列表表示为 {columns,rows}，每行数组按 columns 顺序一一对应；顺序、字段和值均保留，所有时间仍为毫秒。';

export function fullDesignContext(snapshot) {
  const {modeSkill,...state}=snapshot;
  const records=Object.fromEntries(Object.entries(state.records).map(([kind,rows])=>[kind,compactContextRows(rows)]));
  return `${introduction}\n\n项目模式的 Mode Skill 全文\n${modeSkill??'该项目没有 Mode Skill。'}\n\n当前项目的全量轨道记录（JSON）。${contextTableLegend}媒体路径仅用于定位，只有消息实际附带的媒体可直接查看；请勿把路径或文字描述当作已经查看的媒体。\n${JSON.stringify({...state,records})}`;
}

function recordChanges(before,after) {
  // Legacy beats and lyrics may have no ID. Include changed entries in order.
  const key=(entry,index)=>entry?.id??index;
  const old=new Map(before.map((entry,index)=>[key(entry,index),entry]));
  const next=new Map(after.map((entry,index)=>[key(entry,index),entry]));
  const added=[],updated=[],removed=[];
  for(const [id,entry] of next) {
    if(!old.has(id))added.push({id,entry});
    else if(JSON.stringify(old.get(id))!==JSON.stringify(entry))updated.push({id,entry});
  }
  for(const id of old.keys())if(!next.has(id))removed.push(id);
  const defaultOrder=[...old.keys()].filter(id=>next.has(id)).concat(added.map(row=>row.id));
  const nextOrder=[...next.keys()];
  const order=defaultOrder.every((id,index)=>id===nextOrder[index])?undefined:nextOrder;
  if(added.length||updated.length||removed.length||order) return {added,updated,removed,...(order?{order}:{})};
  return null;
}

export function deltaDesignContext(previous,snapshot) {
  const changes={};
  for(const field of ['title','durationMs','modeId','modeSkill','tracks','advisorScope']) {
    if(JSON.stringify(previous[field])!==JSON.stringify(snapshot[field]))changes[field]=snapshot[field];
  }
  for(const key of Object.keys(snapshot.records)) {
    const change=recordChanges(previous.records[key]??[],snapshot.records[key]);
    if(change)changes[key]=change;
  }
  if(!Object.keys(changes).length)return null;
  for(const key of Object.keys(snapshot.records)) {
    const change=changes[key];
    if(change)for(const kind of ['added','updated'])change[kind]=compactContextRows(change[kind]);
  }
  return `项目状态更新（JSON）\n${JSON.stringify({fromRevision:previous.revision,toRevision:snapshot.revision,changes})}\n${contextTableLegend}`;
}

function contained(root,file) {
  const relative=path.relative(root,file);
  return relative!==''&&!path.isAbsolute(relative)&&relative!=='..'&&!relative.startsWith(`..${path.sep}`);
}

function attachmentKey({kind,path:file}) {
  return JSON.stringify([kind,file]);
}

async function resolveTrackMedia(root,project,attachments,capabilities,attachmentIndexes) {
  const references=[];
  const mainAudio=project.audioPath ? [{kind:'主音轨',mainAudio:true,reference:{audio:project.audioPath}}] : [];
  for(const mark of [...mainAudio,...project.marks]) {
    for(const kind of ['image','video','audio']) {
      const source=mark.reference?.[kind];
      if(!source)continue;
      const keys=kind==='video'?['startMs','endMs']:kind==='audio'?['audioStartMs','audioEndMs']:[];
      const entry={recordId:mark.id,track:mark.kind,kind,path:source,
        ...(mark.mainAudio&&project.audioDurationMs>0?{audioStartMs:0,audioEndMs:project.audioDurationMs}:{}),
        ...Object.fromEntries(keys.filter(key=>mark.reference[key]!==undefined).map(key=>[key,mark.reference[key]]))};
      references.push(entry);
      if(kind==='video') {
        entry.reason='当前专家适配器不支持原生视频输入';
        continue;
      }
      if(kind==='audio') {
        // Track audio is metadata only unless its exact full file was explicitly attached.
        // Never open or slice it just because a record or the main track references it.
        if(attachments.some(item=>item.kind==='audio')&&!/^https?:\/\//i.test(source)&&
           (mark.mainAudio||((entry.audioStartMs??0)===0&&entry.audioEndMs===undefined))) {
          const resolved=path.resolve(root,source);
          const file=contained(root,resolved)?await realpath(resolved).catch(()=>null):null;
          const index=file?attachmentIndexes.get(attachmentKey({kind,path:file})):undefined;
          if(index!==undefined) {
            entry.attachmentIndex=index;
            if(mark.mainAudio)attachments[index].mainAudio=true;
            continue;
          }
        }
        entry.reason='原生音频不会自动发送。需要试听时请在 audio 中明确提供项目内文件；此处仅提供路径与源区间。';
        continue;
      }
      if(!capabilities?.inputModalities?.includes(kind)) {
        entry.reason='当前专家模型未启用图片输入';
        continue;
      }
      if(/^https?:\/\//i.test(source)) {
        entry.reason='外部链接仅作为路径参考';
        continue;
      }
      const mime=IMAGE_TYPES[path.extname(source).toLowerCase()];
      if(!mime) {
        entry.reason='图片格式不受支持';
        continue;
      }
      try {
        const resolved=path.resolve(root,source);
        if(!contained(root,resolved)) {
          entry.reason='参考文件不在项目目录内';
          continue;
        }
        const file=await realpath(resolved);
        if(!contained(root,file)) {
          entry.reason='参考文件不在项目目录内';
          continue;
        }
        const key=attachmentKey({kind,path:file});
        let index=attachmentIndexes.get(key);
        if(index===undefined) {
          const info=await stat(file);
          if(!info.isFile()||!info.size) {
            entry.reason='参考文件为空或不是普通文件';
            continue;
          }
          index=attachments.length;
          attachmentIndexes.set(key,index);
          attachments.push({kind,path:file,name:path.basename(source),mime,automatic:true,expectedSize:info.size});
        }
        entry.attachmentIndex=index;
      } catch {
        entry.reason='参考文件不存在或无法访问';
      }
    }
  }
  return references;
}

async function resolveMedia(store,project,args,capabilities) {
  const root=await realpath(store.directoryFor(project));
  const attachments=[];
  const attachmentIndexes=new Map();
  for(const [field,kind,types] of [['images','image',IMAGE_TYPES],['audio','audio',AUDIO_TYPES]]) {
    const paths=args[field]??[];
    if(!Array.isArray(paths))throw failure('INVALID_CONSULTATION_MEDIA','参考文件路径须为数组。',400);
    for(const entry of paths) {
      if(typeof entry!=='string'||!entry.trim()||entry.length>maxMediaPathLength)throw failure('INVALID_CONSULTATION_MEDIA','参考文件路径无效。',400);
      const ext=path.extname(entry).toLowerCase();
      const mime=Object.hasOwn(types,ext)?types[ext]:undefined;
      // Explicit consultation media is a user-selected input, not a project-track
      // attachment. Allow absolute local paths; relative paths remain project-relative.
      const requested=path.isAbsolute(entry)?path.resolve(entry):path.resolve(root,entry);
      const file=await realpath(requested).catch(error=>{
        if(error.code==='ENOENT'||error.code==='ENOTDIR')throw failure('CONSULTATION_MEDIA_NOT_FOUND',`找不到参考文件 ${path.basename(entry)}。`,404);
        throw error;
      });
      const info=await stat(file);
      if(!info.isFile()||info.size===0)throw failure('INVALID_CONSULTATION_MEDIA','参考文件必须是非空文件。',400);
      const item={kind,path:file,name:path.basename(entry),mime,expectedSize:info.size};
      const key=attachmentKey(item);
      if(!attachmentIndexes.has(key)) {
        attachmentIndexes.set(key,attachments.length);
        attachments.push(item);
      }
    }
  }
  const references=await resolveTrackMedia(root,project,attachments,capabilities,attachmentIndexes);
  return {attachments,references};
}

async function verifyExplicitAudio(media,capability,signal) {
  if(!capability?.inputModalities?.includes('audio'))return;
  const unique=new Map();
  let total=0,totalDurationMs=0;
  const reject=(metric,actual,limit,files,exclusive=false)=>{
    const comparison=exclusive?'必须小于':'不得超过';
    const error=failure('CONSULTATION_AUDIO_LIMIT',`音频预检失败（${metric}）：实际 ${actual}，${comparison} ${limit}；未向此席位发送请求。`,413);
    error.preflight={metric,actual,limit,exclusive,files,requestSent:false};
    throw error;
  };
  for(const item of media) {
    if(item.kind!=='audio'||item.automatic)continue;
    const format=EXPERT_AUDIO_FORMATS[item.mime];
    if(!format)continue;
    if(item.expectedSize>MAX_EXPERT_AUDIO_BYTES)reject('fileBytes',item.expectedSize,MAX_EXPERT_AUDIO_BYTES,[item.name]);
    if(capability.audioProtocol==='dashscope') {
      const encoded=dashscopeAudioDataUrlLength(item.expectedSize,format);
      if(encoded>=DASHSCOPE_AUDIO_DATA_URL_LIMIT)reject('dashscopeDataUrlBytes',encoded,DASHSCOPE_AUDIO_DATA_URL_LIMIT,[item.name],true);
    }
    // Match the runtime's content-based deduplication; budget only unique clips.
    const clip=await readExpertAudio(item,MAX_EXPERT_AUDIO_BYTES,signal).catch(error=>{
      signal?.throwIfAborted();
      if(error.code==='AUDIO_DURATION_LIMIT')reject('durationMs',error.durationMs,MAX_EXPERT_AUDIO_DURATION_MS,[item.name]);
      if(error.code==='INVALID_REQUEST')return null;
      throw error;
    });
    if(!clip)continue; // Existing invalid-format placeholder handling stays in the runtime.
    item.preflightAudio=clip; // Send the same bytes whose duration was verified.
    const key=clip.format+':'+createHash('sha256').update(clip.bytes).digest('hex');
    if(unique.has(key))continue;
    unique.set(key,item.name);
    total+=clip.bytes.length;
    totalDurationMs+=clip.durationMs;
    const files=[...unique.values()];
    if(totalDurationMs>MAX_EXPERT_AUDIO_DURATION_MS)reject('durationMs',totalDurationMs,MAX_EXPERT_AUDIO_DURATION_MS,files);
    if(unique.size>MAX_EXPERT_AUDIO_FILES)reject('fileCount',unique.size,MAX_EXPERT_AUDIO_FILES,files);
    if(total>MAX_EXPERT_AUDIO_BYTES)reject('totalBytes',total,MAX_EXPERT_AUDIO_BYTES,files);
  }
}

export function createDesignConsultations({store,modes,createRuntime,listModels=async()=>[],resolveModel,modeManaged=false}) {
  const root=path.join(store.root,'design-consultations');
  const settingsFile=path.join(root,'default-model.json');
  const templateFile=path.join(root,'advisor-template.json');
  let settingsTail=Promise.resolve();
  const directory=id=>path.join(root,id);
  const overrideFile=id=>path.join(directory(id),'model.json');
  const runtimes=new Map();
  const queues=new Map();
  let closed=false;
  let deletionBarrier=Promise.resolve();
  const deleting=new Set();
  const maxAdvisors=8;
  const rosterFile=id=>path.join(directory(id),'advisors.json');
  const reviewFile=id=>path.join(directory(id),'latest-review.json');
  const capabilities={nativeVideo:false,automaticTrackImages:true,automaticTrackAudio:false,explicitAudio:true,finalReview:true};
  const limits={maxAdvisors,maxTextLength,maxAdvisorDescriptionLength,maxMediaPathLength,
    maxAudioFiles:MAX_EXPERT_AUDIO_FILES,maxAudioBytes:MAX_EXPERT_AUDIO_BYTES,maxAudioDurationMs:MAX_EXPERT_AUDIO_DURATION_MS,
    audioFormats:Object.values(EXPERT_AUDIO_FORMATS),imageFormats:Object.keys(IMAGE_TYPES).map(ext=>ext.slice(1))};
  const advisorDirectory=(id,advisor)=>advisor==='primary'?directory(id):path.join(directory(id),'advisors',advisor);
  async function roster(id) {
    try {return JSON.parse(await readFile(rosterFile(id),'utf8'));}
    catch(error) {
      if(error.code!=='ENOENT')throw error;
      return [{id:'primary',active:true,modelOverride:await readSettings(overrideFile(id))}];
    }
  }
  async function locate(id,consultationId) {
    for(const advisor of await projectAdvisors(id,await store.read(id))) {
      const instance=runtime(id,advisor.id);
      const audit=await instance.trajectory({consultationId});
      if(audit)return {instance,audit};
    }
    throw failure('CONSULTATION_NOT_FOUND','找不到本项目的咨询记录。',404);
  }
  function runtime(id,advisor='primary') {
    if(closed)throw failure('EXPERT_RUNTIME_CLOSED','设计咨询运行时已经关闭。',503);
    if(deleting.has(id))throw failure('PROJECT_DELETING','项目正在移入回收目录。',409);
    const key=id+':'+advisor;
    if(!runtimes.has(key))runtimes.set(key,createRuntime({directory:advisorDirectory(id,advisor),projectId:id}));
    return runtimes.get(key);
  }
  function enqueue(id, operation, signal) {
    const previous=queues.get(id)??Promise.resolve();
    const barrier=deletionBarrier;
    const task=Promise.allSettled([previous,barrier]).then(()=>
      withProcessLock(store.root,'consult:'+id,operation,signal));
    queues.set(id,task);
    const release=()=>{if(queues.get(id)===task)queues.delete(id);};
    return task.finally(release);
  }
  async function template() {
    try {return JSON.parse(await readFile(templateFile,'utf8'));}
    catch(error) {
      if(error.code!=='ENOENT')throw error;
      const defaultModel=await readSettings(settingsFile);
      return {defaultModel,legacyDefaultModel:defaultModel,advisors:[{modelOverride:null}]};
    }
  }
  async function settings() {
    if(modeManaged)return {maxAdvisors,models:await listModels()};
    const {defaultModel,advisors}=await template();
    return {defaultModel,advisors,maxAdvisors,models:await listModels()};
  }
  function updateTemplate(change) {
    const task=settingsTail.then(async()=>{
      const current=await template();
      await saveSettings(templateFile,{...current,...await change()});
      return settings();
    });
    settingsTail=task.catch(()=>{});
    return task;
  }
  const usedSeatsFile=id=>path.join(directory(id),'used-mode-seats.json');
  async function usedSeats(id) {
    try {return JSON.parse(await readFile(usedSeatsFile(id),'utf8'));}
    catch(error) {if(error.code==='ENOENT')return [];throw error;}
  }
  async function projectAdvisors(id,project) {
    const mode=project.modeId?await modes?.read(project.modeId).catch(error=>{if(error.status===404||error.status===400)return null;throw error;}):await modes?.getDefault();
    let legacy=project.designAdvisors;
    if(!Array.isArray(legacy)) {
      if(!modeManaged||await stat(path.join(directory(id),'consultations.json')).then(()=>true,error=>{if(error.code==='ENOENT')return false;throw error;})) {
        const {legacyDefaultModel}=await template();
        legacy=(await roster(id)).map(row=>({...row,effectiveModel:row.modelOverride??legacyDefaultModel}));
      } else legacy=[];
    }
    if(!modeManaged&&!Array.isArray(mode?.designAdvisors))return legacy;
    const current=(mode?.designAdvisors??[]).map(row=>({
      ...row,skill:injectedModeSkill(mode,'design',row),active:true,effectiveModel:row.modelOverride??null,
    }));
    const known=new Map([...legacy,...await usedSeats(id)].map(row=>[row.id,row]));
    for(const row of current)known.delete(row.id);
    return [...current,...Array.from(known.values(),row=>({...row,active:false}))];
  }
  async function rememberModeSeats(id,advisors) {
    const rows=advisors.filter(row=>typeof row.skill==='string');
    if(!rows.length)return;
    const known=new Map((await usedSeats(id)).map(row=>[row.id,row]));
    for(const {id,description,tracks,modelOverride,effectiveModel} of rows)known.set(id,{id,description,tracks,modelOverride,effectiveModel});
    await saveSettings(usedSeatsFile(id),[...known.values()]);
  }
  async function validateModel(value) {
    const model=modelRoute(value);
    if(model&&resolveModel) {
      try {await resolveModel(model);}
      catch {
        throw failure('EXPERT_MODEL_UNAVAILABLE','DSH 无法解析这个专家模型。请检查供应商和模型 ID，或在 DSH 模型设置中配置供应商。');
      }
    }
    return model;
  }
  function activeSeats(advisors) {
    return advisors.map((advisor,index)=>({...advisor,seat:index+1})).filter(row=>row.active);
  }
  function selectSeats(advisors,{targetAdvisorIds}) {
    const active=activeSeats(advisors);
    if(!active.length)throw failure('NO_ACTIVE_ADVISORS','当前项目没有启用的咨询师。',409);
    if(targetAdvisorIds===undefined)throw failure('ADVISOR_TARGET_REQUIRED','请先用 info 查看席位，并显式指定 targetAdvisorIds（即使只有一个席位）。',400);
    if(!Array.isArray(targetAdvisorIds)||!targetAdvisorIds.length||targetAdvisorIds.length>maxAdvisors||
       !targetAdvisorIds.every(id=>typeof id==='string'&&(id==='primary'||idPattern.test(id)))||
       new Set(targetAdvisorIds).size!==targetAdvisorIds.length)
      throw failure('INVALID_ADVISOR_TARGETS','请提供非空且不重复的咨询师 ID 数组。',400);
    const chosen=active.filter(row=>targetAdvisorIds.includes(row.id));
    if(chosen.length!==targetAdvisorIds.length)throw failure('ADVISOR_NOT_FOUND','指定的咨询师不存在或未启用。',404);
    return chosen;
  }
  const reviewSnapshotHash=(snapshot,advisors)=>snapshotHash({snapshot,advisors:(advisors.every(row=>row.seat!==undefined)?advisors:activeSeats(advisors))
    .map(({id,seat,effectiveModel,skill,tracks})=>({id,seat,effectiveModel,...(skill?{skill,tracks}:{})}))});
  async function info(id) {
    if(typeof id!=='string'||!idPattern.test(id))throw failure('INVALID_PROJECT_ID','Cuebank 项目 ID 无效。',400);
    const project=await store.read(id);
    const advisors=await projectAdvisors(id,project);
    let latestReview;
    try {latestReview=JSON.parse(await readFile(reviewFile(id),'utf8'));}
    catch(error) {if(error.code!=='ENOENT')throw error;latestReview=null;}
    if(latestReview) {
      const unchanged=project.revision===latestReview.revision&&
        reviewSnapshotHash(await designSnapshot(store,modes,id,project),latestReview.targetAdvisorIds?activeSeats(advisors).filter(row=>latestReview.targetAdvisorIds.includes(row.id)):advisors)===latestReview.snapshotHash;
      latestReview={...latestReview,currentRevision:project.revision,...(!unchanged?{status:'stale'}:{})};
    }
    const seatInfo=await Promise.all(advisors.map(async (advisor,index)=>{
      let audioProtocol;
      let status=advisor.effectiveModel?'unknown':'unconfigured',inputModalities=[];
      if(advisor.effectiveModel&&resolveModel) {
        try {
          const model=await resolveModel(advisor.effectiveModel);
          if(model) {
            status='ready';
            audioProtocol=model.audioProtocol;
            inputModalities=['text','image','audio'].filter(kind=>(model.inputModalities??['text']).includes(kind));
          }
        } catch {status='unavailable';}
      }
      const {skill,...metadata}=advisor;
      return {...metadata,hasSkill:typeof skill==='string',seat:index+1,capabilities:{status,inputModalities,...(audioProtocol?{audioProtocol}:{}),
        ...(inputModalities.includes('audio')?{maxAudioDurationMs:MAX_EXPERT_AUDIO_DURATION_MS}:{}),
        ...(audioProtocol==='dashscope'?{maxAudioDataUrlBytesExclusive:DASHSCOPE_AUDIO_DATA_URL_LIMIT}:{})}};
    }));
    return {projectId:id,revision:project.revision,advisors:seatInfo,capabilities:{...capabilities},limits:structuredClone(limits),latestReview};
  }
  async function history(id,{before,advisorId}={}) {
    const project=await store.read(id);
    if(before&&!idPattern.test(before))throw failure('INVALID_CONSULTATION_ID','咨询记录 ID 无效。',400);
    const advisors=await projectAdvisors(id,project);
    advisorId??=advisors[0]?.id;
    if(!advisorId)return {advisors,advisorId:null,maxAdvisors,turns:[]};
    const advisor=advisors.find(row=>row.id===advisorId);
    if(!advisor)throw failure('ADVISOR_NOT_FOUND','找不到本项目的咨询师。',404);
    return {advisors:advisors.map(({skill,...row})=>row),advisorId,maxAdvisors,modelOverride:advisor.modelOverride,effectiveModel:advisor.effectiveModel,
      ...await runtime(id,advisorId).history({limit:30,before})};
  }
  return {
    settings,
    setDefault(value) {return updateTemplate(async()=>({defaultModel:await validateModel(value)}));},
    setTemplate(rows) {
      if(!Array.isArray(rows)||rows.length<1||rows.length>maxAdvisors)
        throw failure('INVALID_ADVISORS','请配置 1–8 位咨询师。',400);
      return updateTemplate(async()=>({advisors:await Promise.all(rows.map(async row=>{
        if(!row||typeof row!=='object'||Array.isArray(row)||!Object.hasOwn(row,'modelOverride')||
           Object.keys(row).some(key=>key!=='modelOverride'&&key!=='description'))
          throw failure('INVALID_ADVISORS','咨询师配置无效。',400);
        const description=Object.hasOwn(row,'description')?row.description:undefined;
        if(description!==undefined&&(typeof description!=='string'||description.trim().length>maxAdvisorDescriptionLength))
          throw failure('INVALID_ADVISOR_DESCRIPTION','咨询师说明去除首尾空白后最多 500 字符。',400);
        return {modelOverride:await validateModel(row.modelOverride),...(description?.trim()?{description:description.trim()}:{})};
      }))}));
    },
    async snapshotTemplate() {
      const {defaultModel,advisors}=await template();
      return advisors.map((row,index)=>({id:index===0?'primary':randomUUID(),active:true,
        modelOverride:row.modelOverride,effectiveModel:row.modelOverride??defaultModel,
        ...(row.description?{description:row.description}:{})}));
    },
    info,
    history,
    deleteProject(args) {
      const id=args.projectId;
      if(typeof id!=='string'||!idPattern.test(id))throw failure('INVALID_PROJECT_ID','Cuebank 项目 ID 无效。',400);
      // Both old and new consultations share a content-addressed image store.
      // Wait for existing writes, and defer new writes until cleanup finishes.
      const task=Promise.allSettled([deletionBarrier,...queues.values()]).then(()=>withProcessLock(store.root,'consult:'+id,async()=>{
        deleting.add(id);
        try {
          const project=await store.deleteProject(args);
          const instances=[...runtimes].filter(([key])=>key.startsWith(id+':'));
          for(const [key] of instances)runtimes.delete(key);
          let candidates;
          let partial=false;
          try {
            if((await Promise.allSettled(instances.map(async ([,instance])=>instance.close?.()))).some(row=>row.status==='rejected'))partial=true;
          } catch {
            partial=true;
          }
          try {
            const info=await lstat(root).catch(error=>{if(error.code!=='ENOENT')throw error;});
            if(info) {
              if(!info.isDirectory())throw new Error('Unexpected consultation storage root');
              const target=directory(id);
              const targetInfo=await lstat(target).catch(error=>{if(error.code!=='ENOENT')throw error;});
              if(targetInfo) {
                if(!targetInfo.isDirectory())throw new Error('Unexpected project consultation directory');
                try {candidates=await collectConsultationImageCandidates(target);}
                catch {partial=true;}
                await rm(target,{recursive:true,force:true,maxRetries:4,retryDelay:75});
                if(candidates?.size)await removeUnreferencedConsultationImages(store.root,candidates);
              }
            }
          } catch {
            partial=true;
          }
          return {...project,consultationCleanup:{status:partial?'partial':'completed'}};
        } finally {
          deleting.delete(id);
        }
      }));
      deletionBarrier=task.catch(()=>{});
      return task;
    },
    async trajectory(id,consultationId) {
      await store.read(id);
      if(typeof consultationId!=='string'||!idPattern.test(consultationId))throw failure('INVALID_CONSULTATION_ID','咨询记录 ID 无效。',400);
      const {audit:result}=await locate(id,consultationId);
      if(!result)throw failure('CONSULTATION_NOT_FOUND','找不到本项目的咨询记录。',404);
      return result;
    },
    async nativeTrajectory(id,consultationId) {
      await store.read(id);
      if(typeof consultationId!=='string'||!idPattern.test(consultationId))throw failure('INVALID_CONSULTATION_ID','咨询记录 ID 无效。',400);
      const {instance,audit}=await locate(id,consultationId);
      if(!audit)throw failure('CONSULTATION_NOT_FOUND','找不到本项目的咨询记录。',404);
      const trace=await instance.readNativeTrajectory({consultationId});
      if(!trace)return audit;
      const {sessionId,sessionEvents,startSeq,endSeq}=trace;
      return {...audit,sessionId,sessionEvents,startSeq,endSeq};
    },
    async media(id,consultationId,index) {
      await store.read(id);
      if(typeof consultationId!=='string'||!idPattern.test(consultationId)||!Number.isSafeInteger(index)||index<0) {
        throw failure('INVALID_CONSULTATION_MEDIA','咨询附件定位无效。',400);
      }
      const {instance}=await locate(id,consultationId);
      const image=await instance.media?.({consultationId,index});
      if(!image||!Object.values(IMAGE_TYPES).includes(image.type))throw failure('CONSULTATION_MEDIA_NOT_FOUND','找不到本项目的咨询附件。',404);
      return image;
    },
    async audio(id,consultationId,index) {
      await store.read(id);
      if(typeof consultationId!=='string'||!idPattern.test(consultationId)||!Number.isSafeInteger(index)||index<0||index>=8) {
        throw failure('INVALID_CONSULTATION_MEDIA','咨询音频定位无效。',400);
      }
      const {instance}=await locate(id,consultationId);
      const audio=await instance.audio?.({consultationId,index});
      if(!audio||!['audio/wav','audio/mpeg'].includes(audio.type)||!Buffer.isBuffer(audio.data)||!audio.data.length||audio.data.length>10*1024*1024) {
        throw failure('CONSULTATION_MEDIA_NOT_FOUND','本轮未留存可回放的咨询音频。',404);
      }
      return audio;
    },
    async traceMedia(id,consultationId,coordinates) {
      await store.read(id);
      if(typeof consultationId!=='string'||!idPattern.test(consultationId)
        || ![coordinates.eventIndex,coordinates.messageIndex,coordinates.blockIndex].every(index=>Number.isSafeInteger(index)&&index>=0)) {
        throw failure('INVALID_CONSULTATION_MEDIA','咨询轨迹附件定位无效。',400);
      }
      const {instance}=await locate(id,consultationId);
      const image=await instance.traceMedia?.({consultationId,...coordinates});
      if(!image||!Object.values(IMAGE_TYPES).includes(image.type))throw failure('CONSULTATION_MEDIA_NOT_FOUND','找不到本项目的咨询轨迹附件。',404);
      return image;
    },
    async consult(args,{signal}={}) {
      const {projectId:id,text,action='discuss',expectedRevision,productionApproved}=args;
      if(typeof id!=='string'||!idPattern.test(id))throw failure('INVALID_PROJECT_ID','Cuebank 项目 ID 无效。',400);
      if(action!=='discuss'&&action!=='final_review')throw failure('INVALID_CONSULTATION_ACTION','咨询操作无效。',400);
      if(Object.hasOwn(args,'allAdvisors'))throw failure('INVALID_ADVISOR_TARGETS','不支持 allAdvisors，请通过 targetAdvisorIds 逐一指定席位。',400);
      const isReview=action==='final_review';
      if((!isReview||text!==undefined)&&(typeof text!=='string'||text.trim()===''||text.length>maxTextLength))
        throw failure('INVALID_CONSULTATION_TEXT','请输入 1–20000 字符的咨询问题。',400);
      if(isReview) {
        if(!Number.isSafeInteger(expectedRevision)||expectedRevision<1)
          throw failure('INVALID_REVIEW_REVISION','最终验收须提供有效的 expectedRevision。',400);
        if(productionApproved!==true)throw failure('PRODUCTION_APPROVAL_REQUIRED','最终验收须由制作端先完成自审，并传入 productionApproved: true。',400);
      }
      return enqueue(id,async()=>{
        signal?.throwIfAborted();
        const project=await store.read(id);
        if(isReview&&project.revision!==expectedRevision)
          throw failure('PROJECT_REVISION_CONFLICT','项目版本已变化，请重新读取后再发起最终验收。',409);
        const currentAdvisors=await projectAdvisors(id,project);
        const advisors=selectSeats(currentAdvisors,args);
        const snapshot=structuredClone(await designSnapshot(store,modes,id,project));
         await rememberModeSeats(id,advisors);
        const reviewId=isReview?randomUUID():null;
        const hash=isReview?reviewSnapshotHash(snapshot,advisors):null;
        const prompt=isReview?reviewPrompt(reviewId,snapshot.revision,text):text;
        const outcomes=await Promise.all(advisors.map(async advisor=>{
          const model=advisor.effectiveModel;
          const identity={advisorId:advisor.id,seat:advisor.seat,model};
          let consultationId;
          try {
            if(!model)throw failure('EXPERT_MODEL_NOT_CONFIGURED','请在该模式中为此咨询师选择模型。',409);
            const capabilities=await resolveModel?.(model,signal);
            const {attachments:media,references:trackMedia}=await resolveMedia(store,project,args,capabilities);
            await verifyExplicitAudio(media,capabilities,signal);
            consultationId=randomUUID();
            const {reply}=await runtime(id,advisor.id).ask({consultationId,text:prompt,model,media,trackMedia,
              loadSnapshot:()=>structuredClone(advisor.skill?{...snapshot,modeSkill:advisor.skill,advisorScope:{tracks:advisor.tracks}}:snapshot),formatFull:fullDesignContext,
              formatDelta:isReview?(_previous,fixed)=>fullDesignContext(fixed):deltaDesignContext,signal});
            return {...identity,status:'completed',consultationId,reply,...(isReview?{verdict:reviewVerdict(reply,reviewId)}:{})};
          } catch(error) {return {...identity,status:'failed',error,...(isReview?{consultationId,verdict:'error'}:{})};}
        }));
        signal?.throwIfAborted();
        if(!isReview&&outcomes.length===1&&outcomes[0].status==='failed'&&!outcomes[0].error?.preflight)throw outcomes[0].error;
        const replies=outcomes.map(({error,...row})=>row.status==='failed'?{...row,error:{code:error?.code??'EXPERT_FAILED',message:error?.message??'咨询失败',...(error?.preflight?{preflight:error.preflight}:{})}}:row);
        if(isReview) {
          const finalize=async()=>{
            signal?.throwIfAborted();
            const current=await store.read(id);
            const unchanged=current.revision===snapshot.revision&&reviewSnapshotHash(await designSnapshot(store,modes,id,current),
              activeSeats(await projectAdvisors(id,current)).filter(row=>args.targetAdvisorIds.includes(row.id)))===hash;
            signal?.throwIfAborted();
            const status=!unchanged?'stale':replies.every(row=>row.status==='completed'&&row.verdict==='passed')?'passed':'failed';
            const review={id:reviewId,projectId:id,revision:snapshot.revision,currentRevision:current.revision,snapshotHash:hash,targetAdvisorIds:advisors.map(row=>row.id),
              status,productionApproved:true,completedAt:new Date().toISOString(),
              advisorVerdicts:replies.map(({advisorId,seat,model,consultationId,verdict,error})=>({advisorId,seat,model,consultationId,verdict,...(error?{error}:{})}))};
            // Review is not a project edit. The store lock excludes concurrent project edits
            // during the final comparison and standalone receipt write, without blocking them while experts deliberate.
            await saveSettings(path.join(directory(id),'reviews',`${reviewId}.json`),review);
            await saveSettings(reviewFile(id),review);
            return {replies,review};
          };
          return store.withProjectLock?store.withProjectLock(id,finalize):finalize();
        }
        const {consultationId,reply}=replies[0]??{};
        return {replies,...(replies.length===1?{consultationId,reply}:{})};
      },signal);
    },
    async close() {
      closed=true;
      await Promise.allSettled([deletionBarrier,...queues.values()]);
      await Promise.allSettled([...runtimes.values()].map(instance=>instance.close?.()));
      runtimes.clear();
    },
  };
}
