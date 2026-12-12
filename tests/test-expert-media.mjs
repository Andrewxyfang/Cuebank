import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {spawnSync} from 'node:child_process';
import {mkdtemp,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {ffmpegExecutable} from '../src/core/ffmpeg.js';
import {EXPERT_AUDIO,MAX_EXPERT_AUDIO_BYTES,openAiAudioPart,readExpertAudio,requestExpertCompletion,streamExpertAudio} from '../src/design/expert-media.js';

test('native ranged audio decodes the exact requested samples and rejects incomplete ranges',async t=>{
  if(spawnSync(ffmpegExecutable('ffmpeg'),['-version'],{stdio:'ignore'}).status!==0)return t.skip('Local FFmpeg unavailable');
  const dir=await mkdtemp(path.join(tmpdir(),'cuebank-audio-range-'));
  t.after(()=>rm(dir,{recursive:true,force:true}));
  const file=path.join(dir,'voice.wav'), frames=48000, frameBytes=4;
  const bytes=Buffer.alloc(44+frames*frameBytes);
  bytes.write('RIFF',0);bytes.writeUInt32LE(bytes.length-8,4);
  bytes.write('WAVEfmt ',8);bytes.writeUInt32LE(16,16);bytes.writeUInt16LE(1,20);
  bytes.writeUInt16LE(2,22);bytes.writeUInt32LE(48000,24);bytes.writeUInt32LE(192000,28);
  bytes.writeUInt16LE(frameBytes,32);bytes.writeUInt16LE(16,34);bytes.write('data',36);bytes.writeUInt32LE(frames*frameBytes,40);
  for(let frame=0;frame<frames;frame++)bytes.writeInt16LE(frame%30000,44+frame*frameBytes);
  await writeFile(file,bytes);
  const item={path:file,mime:'audio/wav',expectedSize:bytes.length};
  const clip=range=>readExpertAudio({...item,range},MAX_EXPERT_AUDIO_BYTES);
  const samples=(startMs,endMs)=>bytes.subarray(44+startMs*48*frameBytes,44+endMs*48*frameBytes);
  const result=await clip({startMs:123,endMs:567});
  assert.equal(result.format,'wav');
  assert.equal(result.bytes.readUInt32LE(4)+8,result.bytes.length);
  assert.deepEqual(result.bytes.subarray(44),samples(123,567));
  assert.deepEqual((await clip({startMs:567})).bytes.subarray(44),samples(567,1000));
  assert.deepEqual((await clip({startMs:0,endMs:1000})).bytes,bytes);
  await assert.rejects(clip({startMs:999,endMs:1001}),{code:'INVALID_AUDIO_RANGE'});
  await assert.rejects(clip({startMs:1000}),{code:'INVALID_AUDIO_RANGE'});
  await assert.rejects(clip({startMs:5,endMs:5}),{code:'INVALID_AUDIO_RANGE'});
  await assert.rejects(readExpertAudio({...item,range:{startMs:123,endMs:124}},100),{code:'INVALID_REQUEST'});
  await assert.rejects(readExpertAudio({...item,range:{startMs:0}},100),{code:'INVALID_REQUEST'});
  const controller=new AbortController(); controller.abort();
  await assert.rejects(readExpertAudio({...item,range:{startMs:0}},MAX_EXPERT_AUDIO_BYTES,controller.signal),{name:'AbortError'});
});

test('model probe and native audio stream share the OpenAI-compatible endpoint and content shape',async t=>{
  const requests=[];
  const server=createServer(async (req,res)=>{
    const chunks=[]; for await(const chunk of req)chunks.push(chunk);
    const payload=JSON.parse(Buffer.concat(chunks)); requests.push({url:req.url,authorization:req.headers.authorization,payload});
    if(!payload.stream){ res.setHeader('Content-Type','application/json'); return res.end(JSON.stringify({choices:[{message:{content:'probe'}}]})); }
    res.setHeader('Content-Type','text/event-stream');
    const send=value=>res.write(`data: ${JSON.stringify(value)}\r\n\r\n`);
    send({choices:[{delta:{content:'audio'},finish_reason:null}]});
    send({choices:[{delta:{content:' ok'},finish_reason:'stop'}]});
    send({choices:[],usage:{prompt_tokens:10,completion_tokens:4,prompt_tokens_details:{cached_tokens:2}}});
    res.end('data: [DONE]\r\n\r\n');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const baseUrl=`http://127.0.0.1:${server.address().port}/v1`, apiKey='local-test-key';
  const clip={bytes:Buffer.from([1,2,3]),format:'wav'}, part=openAiAudioPart(clip);
  const response=await requestExpertCompletion({baseUrl,apiKey,model:'test',messages:[{role:'user',content:[part]}]});
  assert.equal((await response.json()).choices[0].message.content,'probe');
  const chunks=[];
  for await(const result of streamExpertAudio({model:'test',system:'instructions',messages:[
    {id:'past',role:'user',content:[{type:'text',text:'historical audio note only'}]},
    {id:'turn',role:'user',content:[{type:'text',text:'current query'},{type:'image',attachment:{id:'image'}}]},
  ],[EXPERT_AUDIO]:{messageId:'turn',attachments:[clip]}},{baseUrl,apiKey,readImage:async()=>({data:Buffer.from([4]),ref:{mediaType:'image/png'}})}))chunks.push(result);
  assert.ok(requests.every(item=>item.url==='/v1/chat/completions'&&item.authorization==='Bearer local-test-key'));
  assert.deepEqual(requests[0].payload.messages[0].content[0],part);
  assert.deepEqual(requests[1].payload.messages[2].content.at(-1),part);
  assert.deepEqual(requests[1].payload.messages[1].content,[{type:'text',text:'historical audio note only'}]);
  assert.deepEqual(requests[1].payload.messages[2].content[1],{type:'image_url',image_url:{url:'data:image/png;base64,BA=='}});
  assert.deepEqual(chunks.find(chunk=>chunk.type==='usage').usage,{inputTokens:8,outputTokens:4,cacheReadTokens:2});
  assert.equal(chunks.at(-2).block.text,'audio ok');
  assert.equal(chunks.at(-1).reason.kind,'stop');
  assert.equal(requests[1].payload.modalities,undefined);
  for await(const _ of streamExpertAudio({model:'qwen3.8-omni-flash',messages:[{id:'turn',role:'user',content:[]}],
    [EXPERT_AUDIO]:{messageId:'turn',attachments:[clip,{...clip,format:'mp3'}]}},{baseUrl,apiKey,audioProtocol:'dashscope'})) {}
  assert.deepEqual(requests[2].payload.modalities,['text']);
  assert.deepEqual(requests[2].payload.messages[0].content.map(p=>p.input_audio.data),['data:audio/wav;base64,AQID','data:audio/mpeg;base64,AQID']);
});
