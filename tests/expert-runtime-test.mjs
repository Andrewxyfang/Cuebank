import assert from 'node:assert/strict';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createExpertRuntime, loadExpertDsh} from '../src/design/expert-runtime.js';
import {EXPERT_AUDIO, MAX_EXPERT_AUDIO_BYTES} from '../src/design/expert-media.js';
const testRoot=await mkdtemp(join(tmpdir(),'cuebank-expert-test-'));
try {
const directory=join(testRoot,'resume');
const requests=[];
const llm={async resolveModelInfo(provider,id){return {provider,id,name:id,context:{contextWindow:100000},inputModalities:['text']}},async *stream(o){requests.push(o); const text='reply-'+requests.length;yield {type:'block-start',index:0,blockType:'text'};yield {type:'text-delta',index:0,text};yield {type:'block-end',index:0,block:{type:'text',text}};if (requests.length === 2) yield {type:'usage',usage:{inputTokens:20,outputTokens:2,cacheReadTokens:10}};yield {type:'finish',reason:{kind:'stop'}};}};
const input=(id,revision)=>({consultationId:id,text:'question '+id,model:{provider:'mock',model:'test'},loadSnapshot:async()=>({revision}),formatFull:s=>`FULL ${s.revision}`,formatDelta:(a,b)=>`DELTA ${a.revision} to ${b.revision}`});
let runtime=createExpertRuntime({directory,llm});
assert.equal((await runtime.ask(input('a',1))).reply,'reply-1');
assert.ok(JSON.stringify(requests[0].messages).includes('FULL 1'));
assert.equal((await runtime.ask(input('b',2))).reply,'reply-2');
assert.ok(JSON.stringify(requests[1].messages).includes('DELTA 1 to 2'));
await runtime.dispose();
runtime=createExpertRuntime({directory,llm});
assert.equal((await runtime.ask(input('c',3))).reply,'reply-3');
assert.ok(JSON.stringify(requests[2].messages).includes('DELTA 2 to 3'));
assert.equal((await runtime.history()).turns.length,3);
 const audit = await runtime.trajectory({consultationId:'c'});
 assert.ok(audit.events.some(e=>e.kind==='request'));
 assert.deepEqual(Object.keys(audit), ['consultationId', 'events']);
 const trajectory = await runtime.readNativeTrajectory({consultationId:'c'});
 assert.ok(trajectory.sessionId);
 assert.equal(trajectory.sessionEvents[trajectory.startSeq].type, 'turn/start');
 assert.equal(trajectory.sessionEvents[trajectory.endSeq].type, 'turn/end');
 assert.equal(trajectory.sessionEvents.at(-1).seq, trajectory.endSeq);
 assert.ok(trajectory.sessionEvents.some(event => event.type === 'system/message'));
 assert.ok(trajectory.sessionEvents.slice(trajectory.startSeq).some(event =>
   event.type === 'assistant/message' && event.data.message.content[0].text === 'reply-3'));
 assert.ok(requests.every(o=>!o.tools?.length));
 await runtime.dispose();
 const ledgerPath = join(directory, 'consultations.json');
 const ledger = JSON.parse(await readFile(ledgerPath, 'utf8'));
 delete ledger.turns[1].sessionRange;
  delete ledger.turns[1].usage;
 await writeFile(ledgerPath, JSON.stringify(ledger));
 runtime = createExpertRuntime({directory});
 const page = await runtime.history({limit: 1, before: 'c'});
  assert.equal(page.turns[0].consultationId, 'b');
  assert.deepEqual(page.turns[0].usage, {inputTokens:20,outputTokens:2,cacheReadTokens:10,totalTokens:32});
  assert.deepEqual((await runtime.history({limit: 1})).usage, page.usage);
  assert.equal(page.usage.totalTokens, 32);
  assert.equal(page.missingUsage, true);
  const recovered = await runtime.readNativeTrajectory({consultationId:'b'});
 assert.ok(recovered.sessionEvents);
 assert.ok(recovered.endSeq < trajectory.startSeq);
 assert.ok(recovered.sessionEvents.slice(recovered.startSeq).some(event =>
   event.type === 'assistant/message' && event.data.message.content[0].text === 'reply-2'));
 const replyEvent = recovered.sessionEvents.findLast(event => event.type === 'assistant/message');
 assert.deepEqual(replyEvent.data.usage, {inputTokens:20,outputTokens:2,cacheReadTokens:10});
 assert.ok(replyEvent.data.stream.length > 0);
 assert.deepEqual(await runtime.readNativeTrajectory({consultationId:'c'}), trajectory);
 assert.equal(requests.length, 3);
 await assert.rejects(runtime.ask(input('no-model-service',4)), /requires an explicit LLM service/);
 await runtime.dispose();
const compactDir=join(testRoot,'compact');
const compactRequests=[];
const compactLlm={...llm,async resolveModelInfo(provider,id){return {provider,id,name:id,context:{contextWindow:8000},inputModalities:['text']}},async *stream(o){compactRequests.push(o);yield* llm.stream(o);}};
const compact=createExpertRuntime({directory:compactDir,llm:compactLlm,compaction:{thresholdRatio:.5,headroomTokens:512,retainTokens:256,maxTokens:256}});
for(let i=1;i<=8;i++) await compact.ask({...input('compact-'+i,i),text:('Detail about project '+i+' '.repeat(2)).repeat(250),formatFull:s=>`FULL ${s.revision}`});
console.log('compaction calls',compactRequests.map(o=>o.purpose));
assert.ok(compactRequests.some(o=>o.purpose==='compaction'));
const after=compactRequests.findIndex(o=>o.purpose==='compaction')+1;
const firstAfterCompaction = compactRequests[after];
const nonSystem=firstAfterCompaction.messages.filter(m=>m.role!=='system');
assert.ok(nonSystem[0].content[0].text.includes('FULL 4'));
assert.equal(nonSystem[1].source.kind,'compact-checkpoint');
assert.ok(!JSON.stringify(nonSystem).includes('DELTA '));
const later=compactRequests[after+1].messages.filter(m=>m.role!=='system');
assert.ok(later[0].content[0].text.includes('FULL 4'));
assert.ok(JSON.stringify(later).includes('DELTA 4 to 5'));
const compactTrace = await compact.readNativeTrajectory({consultationId:'compact-8'});
 for (const type of ['compaction/start','compaction/summary','compaction/end']) {
   assert.ok(compactTrace.sessionEvents.some(event => event.type === type), type);
 }
 await compact.dispose();
const overflowDir=join(testRoot,'overflow');
const overflowRequests=[];
let injectOverflow=false;
const overflowLlm={...llm, async *stream(o){overflowRequests.push(o);if(injectOverflow&&o.purpose!=='compaction'){injectOverflow=false;yield {type:'finish',reason:{kind:'error',failure:{code:'CONTEXT_WINDOW_EXCEEDED',message:'scripted provider overflow'}}};return;}yield*llm.stream(o);}};
const overflow=createExpertRuntime({directory:overflowDir,llm:overflowLlm,compaction:{headroomTokens:512,retainTokens:256,maxTokens:256}});
for(let i=1;i<=3;i++) await overflow.ask({...input('overflow-'+i,i),text:('Historical project details '+i+' ').repeat(180)});
injectOverflow=true;
await overflow.ask(input('overflow-4',4));
assert.ok(overflowRequests.some(o=>o.purpose==='compaction'));
const retry=overflowRequests.at(-1).messages.filter(m=>m.role!=='system');
assert.ok(retry[0].content[0].text.includes('FULL 4'));
assert.equal(retry[1].source.kind,'compact-checkpoint');
assert.ok(!JSON.stringify(retry).includes('DELTA '));
await overflow.dispose();
 const retryRequests=[];
 const transportLlm={...llm, async *stream(options){
   retryRequests.push(options);
   if(retryRequests.length===1){
     yield {type:'finish',reason:{kind:'error',failure:{code:'TRANSPORT',message:'scripted network interruption'}}};
     return;
   }
   yield* llm.stream(options);
 }};
 const retryRuntime=createExpertRuntime({directory:join(testRoot,'transport-retry'),llm:transportLlm});
 try {
   const {reply}=await retryRuntime.ask(input('transport',1));
   assert.match(reply,/^reply-/);
   assert.equal(retryRequests.length,2);
   const trace=await retryRuntime.trajectory({consultationId:'transport'});
   assert.ok(trace.events.some(event=>event.kind==='llm/retry'&&event.data.failure.code==='TRANSPORT'));
 } finally {
   await retryRuntime.dispose();
 }
const load=await loadExpertDsh();
const {defineTool}=await load('dsh-tools');
const toolRequests = [];
const executions = [];
const tool = defineTool({
  name: 'project_revision',
  description: 'Read the revision for the requested project.',
  parameters: {
    project: { type: 'string', required: true },
  },
  output: {
    schema: { type: 'string' },
    render: (_args, value) => [{ type: 'text', text: value }],
  },
  async execute(args, exec) {
    assert.ok(exec.signal instanceof AbortSignal);
    assert.equal(exec.agent.ctx.get('webServer'), undefined);
    executions.push(args.project);
    return 'Revision 42';
  },
});
function* toolCall(name, id) {
  const block = { type: 'tool-call', name, id, arguments: JSON.stringify({ project: 'demo' }) };
  yield { type: 'block-start', index: 0, blockType: 'tool-call' };
  yield { type: 'tool-call-delta', index: 0, id, name, argumentsDelta: block.arguments };
  yield { type: 'block-end', index: 0, block };
  yield { type: 'finish', reason: { kind: 'tool-calls' } };
}
const toolLlm = {
  ...llm,
  async resolveModelInfo(provider, id, signal) {
    return { ...await llm.resolveModelInfo(provider, id, signal), toolUpdate: 'in-history' };
  },
  async *stream(options) {
    const requestIndex = toolRequests.push(options) - 1;
    if (requestIndex === 0) {
      yield* toolCall('project_revision', 'allowed-call');
    } else if (requestIndex === 2) {
      yield* toolCall('project_revision', 'denied-call');
    } else {
      yield* llm.stream(options);
    }
  },
};
const roleDirectory = join(testRoot, 'tools');
let roleRuntime = createExpertRuntime({ directory: roleDirectory, llm: toolLlm, tools: [tool] });
try {
  const {reply} = await roleRuntime.ask(input('tool-enabled', 1));
  assert.match(reply, /^reply-/);
  assert.deepEqual(executions, ['demo']);
  assert.equal(toolRequests.length, 2);
  for (const request of toolRequests) {
    assert.deepEqual(request.tools.map(item => item.name), ['project_revision']);
    assert.equal(request.toolHistory, undefined);
    assert.match(JSON.stringify(request.messages[0]), /explicitly available tools/);
  }
  assert.equal(toolRequests[0].tools[0].parameters.properties.project.type, 'string');
  assert.equal(toolRequests[0].tools[0].execute, undefined);
  const result = toolRequests[1].messages.find(message => message.role === 'tool');
  assert.deepEqual(result?.content, [{ type: 'text', text: 'Revision 42' }]);
  assert.equal(result.toolCallId, 'allowed-call');
  assert.equal(result.isError, false);
  const trace = await roleRuntime.readNativeTrajectory({ consultationId: 'tool-enabled' });
  assert.ok(trace.sessionEvents.some(event => event.type === 'tool/result' && JSON.stringify(event.data).includes('allowed-call')));
  assert.ok((await roleRuntime.trajectory({consultationId: 'tool-enabled'})).events.some(event => event.kind === 'tool/result'));
  await roleRuntime.dispose();

  // Reopen the same session with the role default. History retains the native
  // call/result, but an old declaration cannot reappear or enable dispatch.
  roleRuntime = createExpertRuntime({ directory: roleDirectory, llm: toolLlm });
  const coldTrace = await roleRuntime.readNativeTrajectory({ consultationId: 'tool-enabled' });
  assert.equal(coldTrace.sessionId, trace.sessionId);
  assert.equal(coldTrace.startSeq, trace.startSeq);
  assert.equal(coldTrace.endSeq, trace.endSeq);
  assert.deepEqual(coldTrace.sessionEvents, trace.sessionEvents);
  await roleRuntime.ask(input('tool-disabled', 2));
  assert.deepEqual(executions, ['demo']);
  assert.equal(toolRequests.length, 4);
  for (const request of toolRequests.slice(2)) {
    assert.equal(request.provider, 'mock');
    assert.equal(request.model, 'test');
    assert.ok(!request.tools?.length);
    assert.equal(request.toolHistory, undefined);
    assert.match(JSON.stringify(request.messages[0]), /You have no tools/);
  }
  const denied = toolRequests[3].messages.filter(message => message.role === 'tool').at(-1);
  assert.equal(denied?.toolCallId, 'denied-call');
  assert.equal(denied.isError, true);
  assert.ok(!JSON.stringify(denied.content).includes('Revision 42'));

  await roleRuntime.ask({ ...input('provider-switch', 3), model: { provider: 'mock-alt', model: 'alt' } });
  assert.equal(toolRequests.at(-1).provider, 'mock-alt');
  assert.equal(toolRequests.at(-1).model, 'alt');
  assert.ok(!toolRequests.at(-1).tools?.length);
} finally {
  await roleRuntime.dispose();
}
const {Context}=await load('cordis');
const {default:LocalAttachmentStore}=await load('dsh-attachment-local');
const attachmentContext=new Context();
await attachmentContext.plugin(LocalAttachmentStore,{dshHome:join(testRoot,'attachment-home')});
const png=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
const pngTwo=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==','base64');
const pngThree=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==','base64');
const imagePath=join(testRoot,'image.png');
const imageTwoPath=join(testRoot,'image2.png');
const imageThreePath=join(testRoot,'image3.png');
await writeFile(imagePath,png);
await writeFile(imageTwoPath,pngTwo);
await writeFile(imageThreePath,pngThree);
const imageLlm={...llm,async resolveModelInfo(provider,id){return {provider,id,name:id,context:{contextWindow:100000},inputModalities:['text','image']}}};
const mediaOptions={directory:join(testRoot,'media'),llm:imageLlm,attachments:attachmentContext.attachments};
let imageRuntime=createExpertRuntime(mediaOptions);
try {
  await imageRuntime.ask({...input('image',1),media:[{kind:'image',path:imagePath,name:'folder/image.png',mime:'image/png'}]});
  assert.deepEqual((await imageRuntime.history()).turns[0].attachments,[{kind:'image',name:'image.png',available:true}]);
  const media=await imageRuntime.media({consultationId:'image',index:0});
  assert.ok(media?.data.byteLength>0);
  assert.ok(['image/webp','image/png'].includes(media.type));
  assert.ok(requests.at(-1).messages.some(message=>message.content.some(block=>block.type==='image')));
  assert.equal(await imageRuntime.media({consultationId:'image',index:1}),null);
  // Automatic track media skips already-seen image (marked 'seen') and attaches new imageTwo.
  await imageRuntime.ask({...input('track-media',2),media:[
    {kind:'image',path:join(testRoot,'missing.png'),mime:'image/png',automatic:true,expectedSize:png.length},
    {kind:'image',path:imagePath,mime:'image/png',automatic:true,expectedSize:png.length},
    {kind:'image',path:imageTwoPath,mime:'image/png',automatic:true,expectedSize:pngTwo.length},
  ],trackMedia:[
    {recordId:'missing',path:'attachments/missing.png',attachmentIndex:0},
    {recordId:'seen-already',path:'attachments/image.png',attachmentIndex:1},
    {recordId:'present',path:'attachments/image2.png',attachmentIndex:2},
    {recordId:'clip',path:'attachments/clip.mp4',reason:'视频不支持',startMs:150},
  ]});
  const content=requests.at(-1).messages.findLast(message=>message.role==='user').content;
  const report=JSON.parse(content.find(block=>block.type==='text'&&block.text.startsWith('本轮轨道媒体清单')).text.split('\n')[1]);
  assert.deepEqual(report.map(row=>row.status),['path-only','seen','attached','path-only']);
  assert.equal(report[2].imageNumber,1);
  assert.equal(report[3].startMs,150);
  assert.equal(content.filter(block=>block.type==='image').length,1);
  const expected = [
    {type:'text',text:'question track-media'},
    content.find(block=>block.type==='text'&&block.text.startsWith('本轮轨道媒体清单')),
    {type:'image',index:0,name:'image2.png'},
  ];
  let row = (await imageRuntime.history()).turns[0];
  assert.deepEqual(row.content,expected);
  assert.deepEqual(row.trackMedia,report);
  assert.equal(await imageRuntime.media({consultationId:'track-media',index:1}),null);
  // A later request still contains the actual images from prior turns (deduplicated across history).
  await imageRuntime.ask(input('later',3));
  const audit = await imageRuntime.trajectory({consultationId:'later'});
  const eventIndex = audit.events.findIndex(event=>event.kind==='request'&&event.data?.purpose!=='compaction');
  const messages = audit.events[eventIndex].data.messages;
  const messageIndex = messages.findIndex(message=>message.content.some(block=>block.type==='text'&&block.text==='question image'));
  const blockIndex = messages[messageIndex].content.findIndex(block=>block.type==='image');
  const query = {consultationId:'later',eventIndex,messageIndex,blockIndex};
  assert.deepEqual(await imageRuntime.traceMedia(query),media);
  assert.equal(await imageRuntime.traceMedia({...query,blockIndex:blockIndex-1}),null);
  assert.equal(await imageRuntime.traceMedia({...query,consultationId:'other'}),null);
  assert.equal(await imageRuntime.media({consultationId:'later',index:0}),null);
  // Explicit re-send reuses an identical image already in effective context.
  await imageRuntime.ask({...input('explicit-resend',4),media:[{kind:'image',path:imagePath,name:'image.png',mime:'image/png'}]});
  const dedupedMessages = requests.at(-1).messages;
  const allImageBlocks = dedupedMessages.flatMap(m=>m.content.filter(b=>b.type==='image'));
  assert.equal(allImageBlocks.length,2);
  const firstTurnMsg = dedupedMessages.find(m=>m.content.some(b=>b.type==='text'&&b.text==='question image'));
  assert.ok(firstTurnMsg.content.some(b=>b.type==='image'));
  assert.ok((await imageRuntime.history()).turns[0].mediaEvidence.some(row=>row.kind==='image'&&row.status==='seen'&&row.imageConsultationId==='image'));
  await assert.rejects(imageRuntime.ask({...input('unsent',5),media:[{kind:'image',path:imagePath,mime:'image/png'}],
    loadSnapshot:async()=>{throw new Error('Snapshot unavailable before model request');}}),/Snapshot unavailable/);
  assert.equal(await imageRuntime.media({consultationId:'unsent',index:0}),null);
  assert.deepEqual((await imageRuntime.history()).turns[0].content,[{type:'text',text:'question unsent'}]);
  await imageRuntime.dispose();
  imageRuntime=createExpertRuntime(mediaOptions);
  assert.deepEqual(await imageRuntime.media({consultationId:'image',index:0}),media);
  assert.deepEqual(await imageRuntime.traceMedia(query),media);
  row = (await imageRuntime.history()).turns.find(turn=>turn.consultationId==='track-media');
  assert.deepEqual(row.content,expected);
  assert.deepEqual(row.trackMedia,report);
} finally {
  await imageRuntime.dispose();
}

// Verify failed-turn skipping in projection + automatic IMAGE_OFFLOAD_REQUIRED recovery.
const recoveryRequests=[];
let failTransportOnce=false;
let maxImagesAllowed=10;
const recoveryLlm={
  ...imageLlm,
  async *stream(options){
    recoveryRequests.push(options);
    const imgCount=options.messages.flatMap(m=>m.content).filter(b=>b.type==='image').length;
    if(failTransportOnce){
      failTransportOnce=false;
      yield {type:'finish',reason:{kind:'error',failure:{code:'AUTH',message:'auth failed'}}};
      return;
    }
    if(imgCount>maxImagesAllowed){
      yield {type:'finish',reason:{kind:'error',failure:{code:'IMAGE_OFFLOAD_REQUIRED',message:'当前请求包含的图片过多。',offloadImages:imgCount-maxImagesAllowed}}};
      return;
    }
    yield* llm.stream(options);
  },
};
const recoveryRuntime=createExpertRuntime({directory:join(testRoot,'recovery'),llm:recoveryLlm,attachments:attachmentContext.attachments});
try {
  await recoveryRuntime.ask({...input('r1',1),media:[{kind:'image',path:imagePath,name:'one.png',mime:'image/png'}]});
  // Inject a failed turn with a project delta and image; next turn must skip the failed turn while preserving its state delta.
  failTransportOnce=true;
  await assert.rejects(recoveryRuntime.ask({...input('r-fail',2),media:[{kind:'image',path:imageTwoPath,name:'two.png',mime:'image/png'}]}),/auth failed/);
  await recoveryRuntime.ask({...input('r2',3),media:[{kind:'image',path:imageTwoPath,name:'two.png',mime:'image/png'}]});
  const afterFailed=recoveryRequests.at(-1).messages;
  assert.ok(!afterFailed.some(m=>m.content.some(b=>b.type==='text'&&b.text==='question r-fail')));
  assert.ok(afterFailed.some(m=>m.content.some(b=>b.type==='text'&&b.text.includes('DELTA 1 to 2'))));
  assert.ok(afterFailed.some(m=>m.content.some(b=>b.type==='text'&&b.text.includes('DELTA 2 to 3'))));
  // Now enforce a 2-image cap and ask with a 3rd distinct image: should auto-offload oldest image (one.png) and succeed.
  maxImagesAllowed=2;
  const r3=await recoveryRuntime.ask({...input('r3',4),media:[{kind:'image',path:imageThreePath,name:'three.png',mime:'image/png'}]});
  assert.match(r3.reply,/^reply-/);
  const r3Final=recoveryRequests.at(-1).messages;
  assert.equal(r3Final.flatMap(m=>m.content).filter(b=>b.type==='image').length,2);
  assert.ok(r3Final.some(m=>m.content.some(b=>b.type==='text'&&b.text.includes('早期图片已卸载：one.png'))));
  const r3Trace=await recoveryRuntime.trajectory({consultationId:'r3'});
  assert.ok(r3Trace.events.some(e=>e.kind==='image/offload'&&e.data.offloaded.includes('one.png')));
} finally {
  await recoveryRuntime.dispose();
  await attachmentContext.fiber.dispose();
}
const mediaDirectory=join(testRoot,'native-audio');
const wavePath=join(testRoot,'sent.wav'), invalidPath=join(testRoot,'invalid.wav'), oversizePath=join(testRoot,'oversize.wav');
const wave=Buffer.alloc(56);
wave.write('RIFF',0); wave.writeUInt32LE(48,4); wave.write('WAVEfmt ',8); wave.writeUInt32LE(16,16);
wave.writeUInt16LE(1,20); wave.writeUInt16LE(1,22); wave.writeUInt32LE(8000,24); wave.writeUInt32LE(16000,28);
wave.writeUInt16LE(2,32); wave.writeUInt16LE(16,34); wave.write('data',36); wave.writeUInt32LE(12,40); wave.write('media-secret',44);
await writeFile(wavePath,wave); await writeFile(invalidPath,'not a WAV'); await writeFile(oversizePath,Buffer.alloc(MAX_EXPERT_AUDIO_BYTES+1));
const audioRequests=[];
const mixedLlm={...llm, async resolveModelInfo(provider,id){return {...await llm.resolveModelInfo(provider,id),inputModalities:id==='text-only'?['text']:['text','audio']};},
  async *stream(o){const audio=o[EXPERT_AUDIO]; audioRequests.push({audio,messages:o.messages}); audio?.onSubmitted?.(); yield*llm.stream(o);}};
const mediaItem=(path,name,mime='audio/wav',kind='audio')=>({kind,path,name,mime});
let audioRuntime=createExpertRuntime({directory:mediaDirectory,llm:mixedLlm});
try {
  await audioRuntime.ask({...input('unsupported',1),model:{provider:'mock',model:'text-only'},media:[mediaItem(wavePath,'recording.wav'),mediaItem('not-read.png','still.png','image/png','image')]});
  assert.equal(audioRequests[0].audio,undefined);
  assert.match(JSON.stringify(audioRequests[0].messages),/未提供音频/);
  assert.match(JSON.stringify(audioRequests[0].messages),/未提供图片/);
  await audioRuntime.ask({...input('audio',2),media:[mediaItem(wavePath,'sent.wav'),mediaItem(wavePath,'not-wav.ogg','audio/ogg'),mediaItem(invalidPath,'invalid.wav'),mediaItem(oversizePath,'oversize.wav')]});
  const {audio}=audioRequests.at(-1);
  assert.equal(audio.attachments.length,1);
  assert.equal(audio.attachments[0].format,'wav');
  assert.deepEqual(audio.attachments[0].bytes,wave);
  assert.ok(audioRequests.at(-1).messages.some(message=>message.id===audio.messageId));
  const assertTextOnly=serialized=>{
    assert.match(serialized,/音频参考/); assert.match(serialized,/有效的 WAV 或 MP3/); assert.match(serialized,/10 MiB/);
    assert.ok(!serialized.includes(wave.toString('base64'))); assert.doesNotMatch(serialized,/media-secret|input_audio/);
  };
  assertTextOnly(JSON.stringify(await audioRuntime.trajectory({consultationId:'audio'})));
  assertTextOnly(JSON.stringify(await audioRuntime.readNativeTrajectory({consultationId:'audio'})));
  await audioRuntime.dispose();
  assertTextOnly(await readFile(join(mediaDirectory,'consultations.json'),'utf8'));
  audioRuntime=createExpertRuntime({directory:mediaDirectory,llm:mixedLlm});
  assert.deepEqual(await audioRuntime.audio({consultationId:'audio',index:0}),{data:wave,type:'audio/wav'});
  assert.equal(await audioRuntime.audio({consultationId:'unsupported',index:0}),null);
  assert.ok((await audioRuntime.history()).turns[0].mediaEvidence.some(row=>row.kind==='audio'&&row.status==='attached'&&row.audioIndex===0));
  await audioRuntime.ask(input('audio-followup',3));
  assert.equal(audioRequests.at(-1).audio,undefined);
  assertTextOnly(JSON.stringify(audioRequests.at(-1).messages));
} finally { await audioRuntime.dispose(); }
console.log('PASS',testRoot);
} finally {
  await rm(testRoot,{recursive:true,force:true});
}
