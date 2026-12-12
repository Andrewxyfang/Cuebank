import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,mkdir,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createServer} from 'node:http';
import {CuebankStore} from '../src/core/store.js';
import {createDesignConsultations,designSnapshot,deltaDesignContext,fullDesignContext} from '../src/design/consultation.js';
import {definitions,designConsultationTool,handler,prefix} from '../src/index.js';

const routeA={provider:'test',model:'a'};
const routeB={provider:'test',model:'b'};

async function fixture(t) {
  const root=await mkdtemp(path.join(tmpdir(),'cuebank-design-'));
  t.after(()=>rm(root,{recursive:true,force:true}));
  const store=new CuebankStore(root);
  const {project}=await store.createEmpty({title:'测试项目'});
  return {root,store,id:project.id};
}

test('all project track rows survive the full snapshot and edits form a delta',async t=>{
  const {store,id}=await fixture(t);
  const skill='---\nname: general-mv\n---\n\n# 创作\n保留纸面质感\n## 轨道规则\n镜头超过半拍\n## 交付\n逐帧验收\n';
  const modes={getDefault:async()=>({id:'general-mv',designSkill:skill})};
  const mark=description=>store.mark({projectId:id,kind:'画面',startMs:100,endMs:200,description});
  const a=await mark('replace me');
  const b=await mark('delete me');
  const before=await designSnapshot(store,modes,id);
  assert.ok(fullDesignContext(before).includes(`项目模式的 Mode Skill 全文\n${skill}\n\n当前项目的全量轨道记录`));
  await store.edit({projectId:id,id:a.mark.id,changes:{description:'new description'}});
  await store.remove({projectId:id,id:b.mark.id});
  await mark('new shot');
  const after=await designSnapshot(store,modes,id);
  const delta=JSON.parse(deltaDesignContext(before,after).split('\n')[1]);
  assert.deepEqual(delta.changes.marks.removed,[b.mark.id]);
  assert.equal(delta.changes.marks.updated[0].entry.description,'new description');
  assert.equal(delta.changes.marks.added[0].entry.description,'new shot');
  assert.equal(deltaDesignContext(after,after),null);
  assert.doesNotMatch(fullDesignContext(after),/delete me|replace me/);
});

test('bound mode sends its full skill to old sessions and resends only when the skill changes', async t => {
  const {store}=await fixture(t);
  const modeId='9e11d40d-a868-4e16-9573-9cdb628aaf05';
  const {project}=await store.createEmpty({title:'自定义模式项目',modeId});
  let skill='## 表现约束\n保持原色\n## 轨道\n逐镜描述\n## 验收\n校对字幕';
  const modes={
    read:async id=>{assert.equal(id,modeId);return {id,designSkill:skill};},
    getDefault:async()=>assert.fail('Should use the project’s bound mode'),
  };
  const initial=await designSnapshot(store,modes,project.id);
  const {modeSkill,...legacy}=initial;
  legacy.trackRules='## 轨道\n逐镜描述';
  const changesFrom=previous=>JSON.parse(deltaDesignContext(previous,initial).split('\n')[1]).changes;
  assert.deepEqual(changesFrom(legacy),{modeSkill:skill});
  assert.equal(deltaDesignContext(initial,await designSnapshot(store,modes,project.id)),null);

  skill=skill.replace('校对字幕','逐句验收字幕');
  const updated=await designSnapshot(store,modes,project.id);
  assert.equal(updated.revision,initial.revision);
  const delta=JSON.parse(deltaDesignContext(initial,updated).split('\n')[1]);
  assert.deepEqual(delta.changes,{modeSkill:skill});
  assert.ok(fullDesignContext(updated).includes(skill));
});

test('consultation resolves overrides, serializes project turns, and validates attachments',async t=>{
  const {root,store,id}=await fixture(t);
  const calls=[];
  const attachments=path.join(store.dir(id),'attachments');
  await mkdir(attachments,{recursive:true});
  await writeFile(path.join(attachments,'shot.png'),'test');
  await writeFile(path.join(root,'unrelated.png'),'test');
  let release;
  const first=new Promise(resolve=>{release=resolve;});
  let entered;
  const started=new Promise(resolve=>{entered=resolve;});
  const service=createDesignConsultations({store,listModels:async()=>[routeA,routeB],resolveModel:async()=>({inputModalities:['text','image']}),
    createRuntime:()=>({history:async()=>({turns:[]}),trajectory:async()=>null,async ask(args) {
      calls.push(args);
      if(args.text==='first'){entered();await first;}
      return {reply:'answer'};
    }}),
  });
  t.after(()=>service.close());
  const tool=designConsultationTool(service);
  assert.equal(tool.output.schema.type,'object');
  for(const key of ['projectId','text','images','audio'])assert.ok(tool.parameters.properties[key]);
  const send=(text,extra)=>tool.execute({projectId:id,targetAdvisorIds:['primary'],text,...extra});
  await assert.rejects(send('needs model'),{code:'EXPERT_MODEL_NOT_CONFIGURED'});
  await mkdir(path.join(root,'design-consultations'),{recursive:true});
  await writeFile(path.join(root,'design-consultations','default-model.json'),JSON.stringify(routeA));
  assert.deepEqual((await service.history(id)).effectiveModel,routeA);
  await assert.rejects(send('missing audio',{audio:['unused.wav']}),{code:'CONSULTATION_MEDIA_NOT_FOUND'});
  const outside=await send('explicit absolute image',{images:[path.join(root,'unrelated.png')]});
  assert.equal(outside.reply,'answer');
  await service.setDefault(routeB);
  const one=send('first',{images:['attachments/shot.png']});
  await started;
  const update=service.setDefault(null);
  const two=send('second');
  assert.equal(calls.length,2);
  release();
  await update;
  const [answerOne,answerTwo]=await Promise.all([one,two]);
  assert.notEqual(answerOne.consultationId,answerTwo.consultationId);
  assert.equal(answerOne.reply,'answer');
  assert.equal(calls[1].media[0].mime,'image/png');
  assert.deepEqual(calls.map(call=>call.model),[routeA,routeA,routeA]);
  await service.setDefault(routeB);
  assert.deepEqual((await service.history(id)).effectiveModel,routeA);
  await assert.rejects(service.trajectory(id,answerOne.consultationId),{code:'CONSULTATION_NOT_FOUND'});
});

test('track media adds project images once and reports unavailable paths with source ranges',async t=>{
  const {root,store,id}=await fixture(t);
  const local=path.join(root,'shot.png');
  await writeFile(local,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64'));
  const {mark}=await store.mark({projectId:id,kind:'画面',startMs:0,endMs:2000,description:'参考',reference:{image:local,video:'https://example.test/shot.mp4',startMs:120,endMs:400,audio:'https://example.test/song.mp3',audioStartMs:50}});
  const calls=[];
  const service=createDesignConsultations({store,resolveModel:async model=>({inputModalities:model.model==='a'?['text','image']:['text']}),createRuntime:()=>({async ask(args){calls.push(args);return {reply:'ok'};}})});
  t.after(()=>service.close());
  const setLegacy=async route=>{const dir=path.join(root,'design-consultations',id);await mkdir(dir,{recursive:true});await writeFile(path.join(dir,'model.json'),JSON.stringify(route));};
  await setLegacy(routeA);
  await service.consult({projectId:id,targetAdvisorIds:['primary'],text:'自动关联'});
  assert.equal(calls[0].media.length,1);
  assert.equal(calls[0].media[0].automatic,true);
  assert.equal(calls[0].trackMedia[0].attachmentIndex,0);
  assert.equal(calls[0].trackMedia[0].recordId,mark.id);
  assert.equal(calls[0].trackMedia[1].startMs,120);
  assert.match(calls[0].trackMedia[1].reason,/视频/);
  assert.equal(calls[0].trackMedia[2].audioStartMs,50);
  assert.match(calls[0].trackMedia[2].reason,/音频/);
  await service.consult({projectId:id,targetAdvisorIds:['primary'],text:'显式附件优先',images:[mark.reference.image]});
  assert.equal(calls[1].media.length,1);
  assert.equal(calls[1].trackMedia[0].attachmentIndex,0);
  await setLegacy(routeB);
  await service.consult({projectId:id,targetAdvisorIds:['primary'],text:'文字模型回退'});
  assert.equal(calls[2].media.length,0);
  assert.equal(calls[2].trackMedia[0].path,mark.reference.image);
  assert.match(calls[2].trackMedia[0].reason,/未启用图片/);
});

test('project main audio is path-only unless explicitly attached',async t=>{
  const {store,id}=await fixture(t);
  const project=await store.read(id), dir=store.directoryFor(project);
  project.audioPath='audio/source.wav';
  project.audioDurationMs=59932;
  project.designAdvisors=[{id:'primary',active:true,effectiveModel:routeA}];
  await mkdir(path.join(dir,'audio'),{recursive:true});
  await writeFile(path.join(dir,project.audioPath),'audio');
  const calls=[];
  let supportsAudio=true;
  const service=createDesignConsultations({store:{root:store.root,directoryFor:()=>dir,read:async()=>project},
    resolveModel:async()=>({inputModalities:supportsAudio?['text','audio']:['text']}),
    createRuntime:()=>({async ask(args){calls.push(args);return {reply:'ok'};}})});
  t.after(()=>service.close());
  await service.consult({projectId:id,targetAdvisorIds:['primary'],text:'自动附主音轨'});
  await service.consult({projectId:id,targetAdvisorIds:['primary'],text:'重复显式附主音轨',audio:[project.audioPath]});
  assert.deepEqual(calls[0].media,[]);
  assert.match(calls[0].trackMedia[0].reason,/不会自动发送/);
  for(const call of calls.slice(1)) {
    assert.equal(call.media.length,1);
    assert.equal(call.media[0].mainAudio,true);
    assert.equal(call.media[0].range,undefined);
    assert.deepEqual(call.trackMedia.map(({track,path,audioStartMs,audioEndMs,attachmentIndex})=>[track,path,audioStartMs,audioEndMs,attachmentIndex]),
      [['主音轨','audio/source.wav',0,59932,0]]);
  }
  supportsAudio=false;
  await service.consult({projectId:id,targetAdvisorIds:['primary'],text:'只收文本'});
  assert.deepEqual(calls[2].media,[]);
  assert.match(calls[2].trackMedia[0].reason,/不会自动发送/);
});

test('track audio retains source ranges without automatically slicing or attaching',async t=>{
  const {store,id}=await fixture(t);
  const project=await store.read(id), dir=store.directoryFor(project);
  const managed='attachments/7c85cb83-a83d-4dfe-af8d-26486b88dcee.wav';
  const unmanaged=path.join(dir,'legacy.wav');
  await mkdir(path.join(dir,'attachments'),{recursive:true});
  for(const file of [path.join(dir,managed),path.join(dir,'attachments/source.m4a'),unmanaged])await writeFile(file,'audio');
  const sources=[
    {audio:managed},
    {audio:managed,audioStartMs:0},
    {audio:managed,audioEndMs:500},
    {audio:managed,audioStartMs:0,audioEndMs:500},
    {audio:managed,audioStartMs:500},
    {audio:managed,audioStartMs:800,audioEndMs:200},
    {audio:unmanaged},
    {audio:'https://example.test/media.wav'},
    {audio:'attachments/missing.wav'},
    {audio:'attachments/source.m4a'},
  ];
  project.marks=sources.map((reference,index)=>({id:`audio-${index}`,kind:'音频',reference}));
  project.designAdvisors=[{id:'primary',active:true,effectiveModel:routeA}];
  const calls=[];
  let supportsAudio=true;
  const service=createDesignConsultations({store:{root:store.root,directoryFor:()=>dir,read:async()=>project},
    resolveModel:async()=>({inputModalities:supportsAudio?['text','audio']:['text']}),createRuntime:()=>({async ask(args){calls.push(args);return {reply:'ok'};}})});
  t.after(()=>service.close());
  await service.consult({projectId:id,targetAdvisorIds:['primary'],text:'自动关联',audio:[managed,path.join(dir,managed)]});
  const [{media,trackMedia}]=calls;
  assert.deepEqual(media.map(({range,automatic})=>[range,automatic]),[[undefined,undefined]]);
  assert.deepEqual(trackMedia.map(entry=>entry.attachmentIndex),[0,0,undefined,undefined,undefined,undefined,undefined,undefined,undefined,undefined]);
  assert.deepEqual(trackMedia.slice(2,6).map(({audioStartMs,audioEndMs})=>[audioStartMs,audioEndMs]),[[undefined,500],[0,500],[500,undefined],[800,200]]);
  for(const row of trackMedia.slice(2))assert.match(row.reason,/不会自动发送/);
  supportsAudio=false;
  await service.consult({projectId:id,targetAdvisorIds:['primary'],text:'没有音频能力'});
  assert.deepEqual(calls[1].media,[]);
  assert.match(calls[1].trackMedia[0].reason,/不会自动发送/);
});

test('consultation forwards more than eight images and more than 20 MiB to the runtime',async t=>{
  const {store,id}=await fixture(t);
  const directory=path.join(store.dir(id),'attachments');
  await mkdir(directory,{recursive:true});
  const files=Array.from({length:10},(_,index)=>`attachments/shot-${index}.png`);
  const bytes=Buffer.alloc(3*1024*1024);
  for(const file of files)await writeFile(path.join(store.dir(id),file),bytes);
  const project=await store.read(id);
  project.marks=files.map((image,index)=>({id:`shot-${index}`,kind:'画面',reference:{image}}));
  const service=createDesignConsultations({store:{root:store.root,directoryFor:()=>store.dir(id),read:async()=>project},
    resolveModel:async()=>({inputModalities:['text','image']}),createRuntime:()=>({async ask({media,trackMedia}){
      assert.equal(media.length,files.length);
      assert.deepEqual(trackMedia.map(row=>row.attachmentIndex),files.map((_,index)=>index));
      return {reply:'ok'};
    }})});
  t.after(()=>service.close());
  await service.setDefault(routeA);
  project.designAdvisors=await service.snapshotTemplate();
  const tool=designConsultationTool(service);
  assert.equal(tool.parameters.properties.images.maxItems,undefined);
  assert.equal((await tool.execute({projectId:id,targetAdvisorIds:['primary'],text:'自动发送'})).reply,'ok');
  assert.equal((await tool.execute({projectId:id,targetAdvisorIds:['primary'],text:'显式发送',images:files})).reply,'ok');
});

test('project deletion clears consultation storage through both Agent and HTTP',async t=>{
  const {root,store,id}=await fixture(t);
  const {project:other}=await store.createEmpty({title:'HTTP project'});
  const closed=[];
  const design=createDesignConsultations({store,createRuntime:({projectId})=>({history:async()=>({turns:[]}),close:async()=>closed.push(projectId)})});
  t.after(()=>design.close());
  const directoryFor=projectId=>path.join(root,'design-consultations',projectId);
  for(const projectId of [id,other.id]){
    await mkdir(path.join(directoryFor(projectId),'sessions'),{recursive:true});
    await writeFile(path.join(directoryFor(projectId),'consultations.json'),'{}');
    await design.history(projectId);
  }
  const removeTool=definitions(store,undefined,design).find(tool=>tool.name==='cuebank_delete_project');
  const {revision}=await store.read(id);
  await assert.rejects(removeTool.execute({projectId:id,expectedRevision:revision+1}));
  assert.ok((await stat(directoryFor(id))).isDirectory());
  const removed=await removeTool.execute({projectId:id,expectedRevision:revision});
  assert.equal(removed.consultationCleanup.status,'completed');
  assert.ok((await stat(removed.trashPath)).isDirectory());
  await assert.rejects(stat(directoryFor(id)),{code:'ENOENT'});
  assert.ok((await stat(directoryFor(other.id))).isDirectory());
  let origin;
  const server=createServer(handler(store,()=>origin,undefined,design));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  origin=`http://127.0.0.1:${server.address().port}`;
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const response=await fetch(`${origin}${prefix}/delete-project`,{method:'POST',headers:{'Content-Type':'application/json','X-Cuebank':'1'},body:JSON.stringify({projectId:other.id,expectedRevision:other.revision})});
  assert.equal(response.status,200);
  assert.equal((await response.json()).consultationCleanup.status,'completed');
  await assert.rejects(stat(directoryFor(other.id)),{code:'ENOENT'});
  assert.deepEqual(closed,[id,other.id]);
});

test('timeline panel settings and trajectory route to the selected project over HTTP',async t=>{
  const {store,id}=await fixture(t);
  const consultationId='12fc9d71-f80b-4d7e-a898-ffec5ed42291';
  const trajectory={consultationId,events:[{kind:'request',data:'recorded request'}]};
  const {project:other}=await store.createEmpty({title:'Other project'});
  const image={type:'image/png',data:Buffer.from([1,2,3,4])};
  const audio={type:'audio/wav',data:Buffer.from('exact submitted clip')};
  const design=createDesignConsultations({store,createRuntime:({projectId})=>({
    audio:async query=>projectId===id&&query.consultationId===consultationId&&query.index===0?audio:null,
    media:async query=>projectId===id&&query.consultationId===consultationId&&[0,9].includes(query.index)?image:null,
    traceMedia:async query=>projectId===id&&query.consultationId===consultationId&&query.eventIndex===0&&query.messageIndex===1&&query.blockIndex===2?image:null,
    history:async()=>({turns:[]}),
    trajectory:async query=>projectId===id&&query.consultationId===consultationId?trajectory:null,
    readNativeTrajectory:async()=>({sessionId:'expert-session',startSeq:0,endSeq:1,sessionEvents:[{type:'turn/start',seq:0},{type:'turn/end',seq:1}],header:{private:'omit'}}),
  })});
  let origin;
  const server=createServer(handler(store,()=>origin,undefined,design));
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  origin=`http://127.0.0.1:${server.address().port}`;
  t.after(async()=>{await new Promise(resolve=>server.close(resolve));await design.close();});
  const request=(endpoint,data)=>fetch(`${origin}${prefix}/${endpoint}`,data===undefined?{}:{
    method:'POST',headers:{'Content-Type':'application/json','X-Cuebank':'1'},body:JSON.stringify(data),
  });
  assert.equal((await request('design-settings',{defaultModel:routeA})).status,410);
  assert.equal((await request('design-consultations',{projectId:id,modelOverride:routeB})).status,404);
  assert.equal((await request('design-settings',{advisors:[{modelOverride:routeB}]})).status,410);
  assert.deepEqual(await (await request(`design-trajectory?id=${id}&consultationId=${consultationId}`)).json(),trajectory);
  assert.deepEqual(await (await request(`design-trace-native?id=${id}&consultationId=${consultationId}`)).json(),{
    ...trajectory,sessionId:'expert-session',startSeq:0,endSeq:1,sessionEvents:[{type:'turn/start',seq:0},{type:'turn/end',seq:1}],
  });
  assert.equal((await request(`design-trajectory?id=${id}&consultationId=invalid`)).status,400);
  assert.equal((await request('design-consultations',{projectId:id,targetAdvisorIds:['primary'],text:'bypass'})).status,404);
  const traceImage=(project,eventIndex='0',messageIndex='1',blockIndex='2')=>
    `design-trace-media?id=${project}&consultationId=${consultationId}&eventIndex=${eventIndex}&messageIndex=${messageIndex}&blockIndex=${blockIndex}`;
  const preview=await request(traceImage(id));
  assert.equal(preview.status,200);
  assert.equal(preview.headers.get('content-type'),'image/png');
  assert.equal(preview.headers.get('cross-origin-resource-policy'),'same-origin');
  assert.deepEqual(Buffer.from(await preview.arrayBuffer()),image.data);
  assert.equal((await fetch(`${origin}${prefix}/${traceImage(id)}`,{method:'HEAD'})).headers.get('content-length'),'4');
  assert.equal((await request(traceImage(other.id))).status,404);
  assert.equal((await request(traceImage(id,'0','1','3'))).status,404);
  assert.equal((await request(traceImage(id,'9007199254740992'))).status,400);
  assert.equal((await request(traceImage(id,'0','','2'))).status,400);
  assert.equal((await request(`design-track-media?id=${id}&consultationId=${consultationId}&index=0`)).status,404);
  const audioUrl=project=>`${origin}${prefix}/design-audio?id=${project}&consultationId=${consultationId}&index=0`;
  const partial=await fetch(audioUrl(id),{headers:{Range:'bytes=0-4'}});
  assert.equal(partial.status,206);
  assert.equal(partial.headers.get('content-type'),'audio/wav');
  assert.deepEqual(Buffer.from(await partial.arrayBuffer()),audio.data.subarray(0,5));
  assert.equal((await fetch(audioUrl(other.id))).status,404);
  assert.equal((await fetch(audioUrl(id).replace('index=0','index=1'))).status,404);
  for(const index of [0,9]) {
    const media=await request(`design-media?id=${id}&consultationId=${consultationId}&index=${index}`);
    assert.equal(media.status,200);
    assert.deepEqual(Buffer.from(await media.arrayBuffer()),image.data);
  }
});
