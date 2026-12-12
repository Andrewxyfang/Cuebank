import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {ffmpegExecutable} from '../src/core/ffmpeg.js';
import {CuebankStore} from '../src/core/store.js';
import {createDesignConsultations} from '../src/design/consultation.js';
import {MAX_EXPERT_AUDIO_BYTES,MAX_EXPERT_AUDIO_DURATION_MS,readExpertAudio} from '../src/design/expert-media.js';

const limit=10_000;
const ffmpeg=ffmpegExecutable('ffmpeg');
const available=()=>spawnSync(ffmpeg,['-version'],{stdio:'ignore'}).status===0;
function wave(ms,value=0) {
  const rate=8000, dataBytes=ms*rate/1000*2;
  const bytes=Buffer.alloc(44+dataBytes,value);
  bytes.write('RIFF',0);bytes.writeUInt32LE(36+dataBytes,4);
  bytes.write('WAVEfmt ',8);bytes.writeUInt32LE(16,16);bytes.writeUInt16LE(1,20);
  bytes.writeUInt16LE(1,22);bytes.writeUInt32LE(rate,24);bytes.writeUInt32LE(rate*2,28);
  bytes.writeUInt16LE(2,32);bytes.writeUInt16LE(16,34);bytes.write('data',36);bytes.writeUInt32LE(dataBytes,40);
  return bytes;
}

async function temp(t) {
  const dir=await mkdtemp(path.join(tmpdir(),'cuebank-test-expert-duration-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  return dir;
}

test('WAV duration is sample-derived, and the 10-second limit is inclusive',async t=>{
  const dir=await temp(t), file=path.join(dir,'input.wav');
  const item={path:file,mime:'audio/wav'};
  await writeFile(file,wave(limit));
  assert.equal(MAX_EXPERT_AUDIO_DURATION_MS,limit);
  assert.equal((await readExpertAudio(item,MAX_EXPERT_AUDIO_BYTES)).durationMs,limit);
  await writeFile(file,wave(limit+1));
  await assert.rejects(readExpertAudio(item,MAX_EXPERT_AUDIO_BYTES),{code:'AUDIO_DURATION_LIMIT',durationMs:limit+1});
  await assert.rejects(readExpertAudio({...item,range:{startMs:0,endMs:limit+1}},MAX_EXPERT_AUDIO_BYTES),
    {code:'AUDIO_DURATION_LIMIT',durationMs:limit+1});
  if(available()) {
    assert.equal((await readExpertAudio({...item,range:{startMs:1}},MAX_EXPERT_AUDIO_BYTES)).durationMs,limit);
    await assert.rejects(readExpertAudio({...item,range:{startMs:0}},MAX_EXPERT_AUDIO_BYTES),
      {code:'AUDIO_DURATION_LIMIT',durationMs:limit+1});
  }
});

test('MP3 duration uses decoded samples and accounts for gapless padding',async t=>{
  if(!available())return t.skip('Local FFmpeg unavailable');
  const dir=await temp(t), file=path.join(dir,'input.mp3');
  const item={path:file,mime:'audio/mpeg'};
  for(const duration of [10,10.001]) {
    const encode=spawnSync(ffmpeg,['-v','error','-f','lavfi','-i',`sine=r=44100:d=${duration}`,'-c:a','libmp3lame','-q:a','3','-y',file]);
    assert.equal(encode.status,0,encode.stderr?.toString());
    const original=await readFile(file);
    if(duration===10) {
      const clip=await readExpertAudio(item,MAX_EXPERT_AUDIO_BYTES);
      assert.equal(clip.durationMs,limit);
      assert.deepEqual(clip.bytes,original);
    } else {
      await assert.rejects(readExpertAudio(item,MAX_EXPERT_AUDIO_BYTES),error=>error.code==='AUDIO_DURATION_LIMIT'&&error.durationMs>limit);
    }
  }
});

test('consultation checks duration per clip before sending to audio-capable seats only',async t=>{
  const root=await temp(t), store=new CuebankStore(root), calls=[];
  const route=model=>({provider:'mock',model});
  const service=createDesignConsultations({store,modes:{getDefault:async()=>({id:'fake',designSkill:'Review'})},
    resolveModel:async ({model})=>({inputModalities:model==='audio'?['text','audio']:['text']}),
    createRuntime:()=>({ask:async ({model})=>{calls.push(model.model);return {reply:'ok'};}})});
  t.after(()=>service.close());
  await service.setDefault(route('audio'));
  await service.setTemplate([{modelOverride:null},{modelOverride:route('text')}]);
  store.snapshotDesignAdvisors=()=>service.snapshotTemplate();
  const {project}=await store.createEmpty({title:'Audio duration'});
  const dir=store.directoryFor(project);
  await writeFile(path.join(dir,'first.wav'),wave(limit));
  await writeFile(path.join(dir,'second.wav'),wave(limit,1));
  await writeFile(path.join(dir,'long.wav'),wave(limit+1));
  const info=await service.info(project.id);
  assert.equal(info.limits.maxAudioDurationMs,limit);
  assert.equal(info.advisors[0].capabilities.maxAudioDurationMs,limit);
  assert.equal(info.advisors[1].capabilities.maxAudioDurationMs,undefined);
  const args={projectId:project.id,text:'Listen to these clips',targetAdvisorIds:project.designAdvisors.map(row=>row.id)};
  const {replies}=await service.consult({...args,audio:['first.wav','long.wav']});
  assert.deepEqual(calls,['text']);
  assert.equal(replies[0].status,'failed');
  assert.equal(replies[0].error.code,'CONSULTATION_AUDIO_LIMIT');
  assert.deepEqual(replies[0].error.preflight,{metric:'durationMs',actual:limit+1,limit,exclusive:false,files:['long.wav'],requestSent:false});
  assert.equal(replies[1].status,'completed');
  const blocked=await service.consult({...args,audio:['first.wav','second.wav']});
  assert.deepEqual(blocked.replies[0].error.preflight,{metric:'durationMs',actual:2*limit,limit,exclusive:false,files:['first.wav','second.wav'],requestSent:false});
  assert.equal(blocked.replies[1].status,'completed');
  await writeFile(path.join(dir,'four.wav'),wave(4000));
  await writeFile(path.join(dir,'six.wav'),wave(6000,1));
  const accepted=await service.consult({...args,audio:['four.wav','six.wav','four.wav']});
  assert.deepEqual(accepted.replies.map(reply=>reply.status),['completed','completed']);
  const final=await service.consult({action:'final_review',projectId:project.id,expectedRevision:project.revision,
    productionApproved:true,targetAdvisorIds:args.targetAdvisorIds,audio:['long.wav']});
  assert.deepEqual(final.replies[0].error.preflight,replies[0].error.preflight);
  assert.equal(final.review.status,'failed');
  assert.equal(calls.filter(model=>model==='audio').length,1);
});
