import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {inflateSync} from 'node:zlib';

function readSample(part) {
  if(part.type==='image_url') {
    const png=Buffer.from(part.image_url.url.split(',')[1],'base64');
    const length=png.readUInt32BE(33);
    const [filter,red,green,blue]=inflateSync(png.subarray(41,41+length));
    assert.equal(filter,0);
    return blue>red?'blue':green>100?'yellow':'red';
  }
  const wav=Buffer.from(part.input_audio.data,'base64');
  assert.equal(wav.toString('ascii',8,12),'WAVE');
  let beeps=0;
  for(let i=44;i+32000<=wav.length;i+=32000){
    if(wav.subarray(i,i+32000).some(byte=>byte!==0))beeps++;
  }
  return String(beeps);
}
import {testExpertModel} from '../src/design/expert-probe.js';

test('provider probe checks actual replies and never sends disabled inputs',async t=>{
  const calls=[];
  const server=createServer(async(req,res)=>{
    let raw=''; for await(const part of req)raw+=part;
    const {model,messages,stream}=JSON.parse(raw);
    const {content}=messages[0];
    calls.push(content);
    if(req.headers.authorization!=='Bearer mock-key'){res.writeHead(401).end();return;}
    if(model==='reject'){res.writeHead(415).end();return;}
    const text=typeof content==='string'?content.split(' ').at(-1):model==='read-media'?readSample(content[1]):'wrong';
    if(stream) {
      res.setHeader('content-type','text/event-stream');
      res.end(`data: ${JSON.stringify({choices:[{delta:{content:text},finish_reason:'stop'}]})}\n\ndata: [DONE]\n\n`);
      return;
    }
    res.setHeader('content-type','application/json');res.end(JSON.stringify({choices:[{message:{content:text}}]}));
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const baseUrl=`http://127.0.0.1:${server.address().port}/v1`;
  const run=async(inputModalities,key='mock-key',id='demo')=>(await testExpertModel({baseUrl,key,model:{id,inputModalities}})).results;
  const full=await run(['text','image','audio']);
  assert.equal(full.text.status,'passed');
  assert.equal(full.image.status,'failed');
  assert.equal(full.audio.status,'failed');
  assert.match(calls.find(c=>c?.[1]?.type==='image_url')[1].image_url.url,/^data:image\/png;base64,/);
  const audio=calls.find(c=>c?.[1]?.type==='input_audio')[1].input_audio;
  assert.equal(audio.format,'wav');
  assert.equal(Buffer.from(audio.data,'base64').toString('ascii',0,4),'RIFF');
  const only=await run(['text']);assert.equal(only.image.status,'disabled');assert.equal(only.audio.status,'disabled');
  assert.equal(calls.length,4);
  assert.match((await run(['text'],'bad-key')).text.message,/鉴权/);
  assert.match((await run(['text'],'mock-key','reject')).text.message,/415/);
  const recognized=await run(['text','image','audio'],'mock-key','read-media');
  assert.deepEqual(Object.values(recognized).map(row=>row.status),['passed','passed','passed']);
});
