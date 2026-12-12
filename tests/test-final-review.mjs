import assert from 'node:assert/strict';
import {mkdir,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {CuebankStore} from '../src/core/store.js';
import {createDesignConsultations} from '../src/design/consultation.js';

const route=name=>({provider:'mock',model:name});
const reviewLine=(text,verdict='PASS')=>text.split('\n').find(line=>line.startsWith('CUEBANK_FINAL_REVIEW_V1 ')&&line.endsWith(` ${verdict}`));

async function fixture(t,ask=async()=>({reply:'ok'})) {
  const root=await mkdtemp(path.join(tmpdir(),'cuebank-final-review-'));
  const store=new CuebankStore(root);
  const mode={id:'fake',designSkill:'review criterion'};
  const options={store,modes:{getDefault:async()=>mode},resolveModel:async model=>({inputModalities:model.model==='second'?['text']:['text','image','audio']}),createRuntime:()=>({ask})};
  const service=createDesignConsultations(options);
  t.after(async()=>{await service.close();await rm(root,{recursive:true,force:true});});
  await service.setDefault(route('first'));
  store.snapshotDesignAdvisors=()=>service.snapshotTemplate();
  const {project:before}=await store.createEmpty({title:'One seat'});
  await service.setTemplate([{modelOverride:null,description:'  Board continuity  '},{modelOverride:route('second'),description:'  '}]);
  const {project}=await store.createEmpty({title:'Two seats'});
  return {root,store,mode,options,service,project,before,review:{action:'final_review',projectId:project.id,expectedRevision:project.revision,productionApproved:true,targetAdvisorIds:project.designAdvisors.map(row=>row.id)}};
}

test('oversize explicit audio blocks only the receiving seat before any model request',async t=>{
  const calls=[];
  const {project,store,options,review}=await fixture(t,async ({model})=>{calls.push(model.model);return {reply:'ok'};});
  const service=createDesignConsultations({...options,resolveModel:async model=>model.model==='first'
    ?{inputModalities:['text','audio'],audioProtocol:'dashscope'}:{inputModalities:['text']}});
  t.after(()=>service.close());
  const dir=store.directoryFor(project);
  await mkdir(path.join(dir,'work'),{recursive:true});
  await writeFile(path.join(dir,'work','song.mp3'),Buffer.alloc(7_500_000));
  const args={projectId:project.id,text:'listen',targetAdvisorIds:review.targetAdvisorIds,audio:['work/song.mp3']};
  const {replies}=await service.consult(args);
  assert.deepEqual(calls,['second']);
  assert.equal(replies[0].error.code,'CONSULTATION_AUDIO_LIMIT');
  assert.deepEqual(replies[0].error.preflight,{metric:'dashscopeDataUrlBytes',actual:10_000_023,limit:10_000_000,exclusive:true,files:['song.mp3'],requestSent:false});
  assert.equal(replies[1].status,'completed');
  const one=await service.consult({...args,targetAdvisorIds:[replies[0].advisorId]});
  assert.deepEqual(calls,['second']);
  assert.equal(one.replies[0].error.preflight.requestSent,false);
  assert.equal((await service.consult({...review,audio:args.audio})).review.status,'failed');
});

test('info exposes frozen metadata, limits and capabilities; discussion explicitly selects multi-seat targets',async t=>{
  const entered=[];
  const {service,before,project}=await fixture(t,async ({model,text})=>{entered.push([model.model,text]);return {reply:model.model};});
  const projectId=project.id;
  const info=await service.info(projectId);
  assert.equal(info.latestReview,null);
  assert.equal(info.advisors[0].description,'Board continuity');
  assert.equal(info.advisors[1].description,undefined);
  assert.equal((await service.info(before.id)).advisors[0].description,undefined);
  assert.equal(info.capabilities.automaticTrackAudio,false);
  assert.deepEqual(info.advisors[0].capabilities.inputModalities,['text','image','audio']);
  assert.deepEqual(info.advisors[1].capabilities.inputModalities,['text']);
  assert.equal(info.limits.maxAdvisorDescriptionLength,500);
  await assert.rejects(service.setTemplate([{modelOverride:null,description:'a'.repeat(501)}]),{code:'INVALID_ADVISOR_DESCRIPTION'});
  await service.setTemplate([{modelOverride:null,description:'new'}]);
  const p={projectId,text:'review the edits'};
  const second=project.designAdvisors[1].id;
  await assert.rejects(service.consult(p),{code:'ADVISOR_TARGET_REQUIRED'});
  for(const extra of [{targetAdvisorIds:[second,second]},{targetAdvisorIds:[]},{targetAdvisorIds:[second],allAdvisors:true}])
    await assert.rejects(service.consult({...p,...extra}),{code:'INVALID_ADVISOR_TARGETS'});
  assert.deepEqual(entered,[]);
  const result=await service.consult({...p,targetAdvisorIds:[second]});
  assert.equal(result.reply,'second');
  assert.equal(result.replies[0].seat,2);
  assert.equal((await service.consult({...p,projectId:before.id,targetAdvisorIds:['primary']})).reply,'first');
  assert.equal((await service.info(projectId)).advisors[0].description,'Board continuity');
});

test('final review pins full snapshot, fans out and persists a non-mutating unanimous receipt',async t=>{
  let started=0,release;
  const both=new Promise(resolve=>{release=resolve;});
  const {root,store,options,service,project,review}=await fixture(t,async args=>{
    const fixed=await args.loadSnapshot();
    assert.match(args.formatDelta(fixed,fixed),/review criterion/);
    assert.equal(fixed.revision,review.expectedRevision);
    assert.doesNotMatch(args.text,/Board continuity/);
    if(++started===2)release();
    await both;
    return {reply:`${reviewLine(args.text)}\r\nMatches the mode.`};
  });
  await assert.rejects(service.consult({...review,expectedRevision:review.expectedRevision+1}),{code:'PROJECT_REVISION_CONFLICT'});
  await assert.rejects(service.consult({...review,productionApproved:false}),{code:'PRODUCTION_APPROVAL_REQUIRED'});
  await assert.rejects(service.consult({...review,targetAdvisorIds:undefined}),{code:'ADVISOR_TARGET_REQUIRED'});
  assert.equal(started,0);
  const result=await service.consult(review,{signal:AbortSignal.timeout(2000)});
  assert.equal(result.review.status,'passed');
  assert.equal((await store.read(project.id)).revision,project.revision);
  assert.deepEqual(result.review.advisorVerdicts.map(row=>row.verdict),['passed','passed']);
  const archived=JSON.parse(await readFile(path.join(root,'design-consultations',project.id,'reviews',`${result.review.id}.json`),'utf8'));
  assert.deepEqual(archived,result.review);
  await service.close();
  const reopened=createDesignConsultations(options);
  try {
    assert.deepEqual((await reopened.info(project.id)).latestReview,archived);
    await store.rename({projectId:project.id,title:'Edited later',expectedRevision:project.revision});
    const stale=(await reopened.info(project.id)).latestReview;
    assert.equal(stale.status,'stale');
    assert.equal(stale.currentRevision,project.revision+1);
  } finally {await reopened.close();}
});

test('final review can select a single role without asking the other seat',async t=>{
  const called=[];
  const {service,review,project}=await fixture(t,async args=>{
    called.push(args.model.model);
    return {reply:reviewLine(args.text)};
  });
  const targetAdvisorIds=[review.targetAdvisorIds[1]];
  const result=await service.consult({...review,targetAdvisorIds});
  assert.deepEqual(called,['second']);
  assert.deepEqual(result.review.targetAdvisorIds,targetAdvisorIds);
  assert.equal(result.review.status,'passed');
  assert.equal((await service.info(project.id)).latestReview.status,'passed');
});

test('final review fails closed for prose, wrong ID, contradictory headers, explicit rejection or provider errors',async t=>{
  let outcome;
  const {service,review}=await fixture(t,async args=>{
    if(args.model.model==='first')return {reply:reviewLine(args.text)};
    if(outcome==='error')throw new Error('mock failure');
    if(outcome==='failed')return {reply:reviewLine(args.text,'FAIL')};
    const pass=reviewLine(args.text);
    return {reply:outcome==='invalid-multiple'?`${pass}\n${reviewLine(args.text,'FAIL')}`:
      outcome==='invalid-wrong-id'?pass.replace(/ [0-9a-f-]{36} /,' incorrect-id '):`I did not pass. The expected answer was ${pass}`};
  });
  for(outcome of ['invalid-prose','invalid-wrong-id','invalid-multiple','failed','error']) {
    const result=await service.consult(review);
    assert.equal(result.review.status,'failed');
    assert.equal(result.review.advisorVerdicts[1].verdict,outcome.split('-')[0]);
  }
});

test('final review goes stale when project or design Skill changes while the seats review the original snapshot',async t=>{
  let mutate;
  const {service,store,mode,project,review}=await fixture(t,async args=>{
    const fixed=await args.loadSnapshot();
    if(args.model.model==='first')await mutate();
    assert.equal((await args.loadSnapshot()).modeSkill,fixed.modeSkill);
    assert.equal((await args.loadSnapshot()).revision,project.revision);
    return {reply:reviewLine(args.text)};
  });
  mutate=()=>{mode.designSkill='new criterion';};
  assert.equal((await service.consult(review)).review.status,'stale');
  assert.equal((await service.info(project.id)).latestReview.status,'stale');
  mutate=()=>store.rename({projectId:project.id,title:'Edited while reviewing',expectedRevision:project.revision});
  const result=await service.consult(review);
  assert.equal(result.review.status,'stale');
  assert.equal(result.review.currentRevision,project.revision+1);
});
