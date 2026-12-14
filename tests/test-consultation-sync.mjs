import assert from 'node:assert/strict';
import {fork} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {test} from 'node:test';
import {createExpertRuntime} from '../src/design/expert-runtime.js';

const llm={
  async resolveModelInfo(provider,id){return {provider,id,name:id,context:{contextWindow:100000},inputModalities:['text']};},
  async *stream(options){
    const text=JSON.stringify(options.messages).includes('question first')?'has first':'missing first';
    if(process.send&&process.argv[3]==='first'){
      process.send('pending');
      await once(process,'message');
    }
    yield {type:'block-start',index:0,blockType:'text'};
    yield {type:'text-delta',index:0,text};
    yield {type:'block-end',index:0,block:{type:'text',text}};
    yield {type:'finish',reason:{kind:'stop'}};
  },
};
const input=id=>({consultationId:id,text:'question '+id,model:{provider:'mock',model:'test'},
  loadSnapshot:async()=>({revision:1}),formatFull:()=>'mock snapshot',formatDelta:()=>''});

if(process.argv[2]==='writer'){
  const runtime=createExpertRuntime({directory:process.argv[4],llm});
  try {
    await runtime.history();
    process.send('ready');
    await once(process,'message');
    const result=await runtime.ask(input(process.argv[3]));
    assert.equal(result.reply,'has first');
  } finally {await runtime.dispose();process.disconnect();}
}else{
  async function fixture(t) {
    const directory=await mkdtemp(join(tmpdir(),'cuebank-consult-sync-'));
    t.after(()=>rm(directory,{recursive:true,force:true,maxRetries:3}));
    return directory;
  }
  test('read-only viewers follow changes without failing pending turns or rewriting the ledger',async t=>{
    const directory=await fixture(t);
    const file=join(directory,'consultations.json');
    const observer=createExpertRuntime({directory,llm});
    assert.equal((await observer.history()).turns.length,0);
    await assert.rejects(readFile(file),{code:'ENOENT'});
    const turn={consultationId:'a',status:'pending',events:[],attachments:[],content:[]};
    const ledger={turns:[turn],sessionId:'example'};
    await writeFile(file,JSON.stringify(ledger));
    const second=createExpertRuntime({directory,llm});
    for(const runtime of [observer,second]) assert.equal((await runtime.history()).turns[0].status,'pending');
    assert.deepEqual(JSON.parse(await readFile(file,'utf8')),ledger);
    Object.assign(turn,{status:'completed',reply:'new reply',events:[{kind:'done'}]});
    await writeFile(file,JSON.stringify(ledger));
    assert.equal((await observer.history()).turns[0].reply,'new reply');
    assert.deepEqual((await observer.trajectory({consultationId:'a'})).events,turn.events);
    await Promise.all([observer.dispose(),second.dispose()]);
  });

  test('concurrent processes resume the same native session and a cached reader can write again',
    {skip:!process.env.DSH_INSTALL_DIR,timeout:60000},async t=>{
      const directory=await fixture(t);
      const reader=createExpertRuntime({directory,llm});
      await reader.history();
      function worker(id) {
        const child=fork(new URL(import.meta.url),['writer',id,directory],{execArgv:[],windowsHide:true});
        t.after(()=>{if(child.exitCode===null)child.kill();});
        return {child,ready:once(child,'message'),exit:once(child,'exit')};
      }
      const a=worker('first'),b=worker('second');
      await Promise.all([a.ready,b.ready]);
      const pending=once(a.child,'message');
      a.child.send('start');
      assert.equal((await pending)[0],'pending');
      b.child.send('start');
      assert.equal((await reader.history()).turns[0].status,'pending');
      const cold=createExpertRuntime({directory,llm});
      assert.equal((await cold.history()).turns[0].status,'pending');
      a.child.send('resume');
      assert.equal((await a.exit)[0],0);
      assert.equal((await b.exit)[0],0);
      assert.equal((await reader.ask(input('third'))).reply,'has first');
      assert.equal((await cold.ask(input('first'))).reply,'has first');
      const page=await reader.history();
      assert.deepEqual(page.turns.map(t=>t.consultationId),['third','second','first']);
      assert.ok(page.turns.every(t=>t.status==='completed'));
      const traces=await Promise.all(page.turns.map(t=>cold.readNativeTrajectory(t)));
      assert.equal(new Set(traces.map(t=>t.sessionId)).size,1);
      await Promise.all([reader.dispose(),cold.dispose()]);
    });
}
