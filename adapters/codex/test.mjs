import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,readFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

test('independent Codex clients race for a single workbench per directory',async t=>{
  const data=await mkdtemp(join(tmpdir(),'cuebank-shared-'));
  const clients=[];
  t.after(async()=>{
    await Promise.allSettled(clients.map(client=>client.close()));
    await rm(data,{force:true,recursive:true,maxRetries:3});
  });
  const entry=resolve(process.env.CUEBANK_TEST_PLUGIN||'dist/cuebank-marketplace/plugins/cuebank','adapters/codex/server.mjs');
  async function start(root) {
    const client=new Client({name:'peer',version:'1'});
    clients.push(client);
    await client.connect(new StdioClientTransport({command:process.execPath,args:[entry],env:{...process.env,CUEBANK_CODEX_DATA_DIR:root}}));
    return client;
  }
  async function url(client) {
    const result=await client.callTool({name:'cuebank_workbench',arguments:{}});
    assert.ok(!result.isError,result.content[0].text);
    return JSON.parse(result.content[0].text).url;
  }
  const [a,b,c]=await Promise.all([start(data),start(data),start(join(data,'other'))]);
  const [first,second,other]=await Promise.all([url(a),url(b),url(c)]);
  assert.equal(first,second);
  assert.notEqual(first,other);
  await a.close();
  assert.equal(await url(b),first);
  assert.equal((await fetch(first)).status,200);
  assert.equal(await url(await start(data)),first);
});

test('Codex stdio and browser share one Cuebank store',async t=>{
  const data=await mkdtemp(join(tmpdir(),'cuebank-codex-'));
  const client=new Client({name:'test',version:'1'});
  t.after(async()=>{await client.close();await rm(data,{force:true,recursive:true,maxRetries:3});});
  const entry=resolve(process.env.CUEBANK_TEST_PLUGIN||'dist/cuebank-marketplace/plugins/cuebank','adapters/codex/server.mjs');
  await client.connect(new StdioClientTransport({command:process.execPath,args:[entry],env:{...process.env,CUEBANK_CODEX_DATA_DIR:data}}));
  const {tools}=await client.listTools();
  assert.equal(tools.length,10);
  const call=async(name,args={})=>{
    const result=await client.callTool({name:'cuebank_'+name,arguments:args});
    assert.ok(!result.isError,result.content[0].text);
    return JSON.parse(result.content[0].text);
  };
  const {url}=await call('workbench');
  assert.equal((await call('workbench')).url,url);
  assert.match(await (await fetch(url)).text(),/browser.js/);
  const api=url+'api/cuebank-open/';
  const preview=await fetch(api+'project-timeline.png');
  assert.equal(preview.status,200);
  assert.equal(preview.headers.get('content-type'),'image/png');
  const png=Buffer.from(await preview.arrayBuffer());
  assert.equal(png.readUInt32BE(16),2217);
  assert.equal(png.readUInt32BE(20),1306);
  if(process.env.CUEBANK_TEST_EXPERTS==='1'){
    const response=await fetch(api+'design-providers');
    assert.equal(response.status,200);
    const {providers,catalog}=await response.json();
    assert.deepEqual(providers,[]);
    assert.ok(Object.keys(catalog).length);
  }
  assert.equal((await fetch(api+'projects',{headers:{Origin:'https://example.com'}})).status,403);
  assert.equal((await call('mode')).title,'MV动画原创');
  const {projectId}=await call('create_project',{title:'测试'});
  await call('attach',{projectId,items:[{kind:'画面',startMs:0,endMs:1200,description:'清晨'}]});
  assert.match(await (await fetch(api+'project?id='+projectId)).text(),/清晨/);
  assert.equal((await call('consult_design',{action:'info',projectId})).advisors.length,2);
  const created=await fetch(api+'projects',{method:'POST',headers:{'X-Cuebank':'1','Content-Type':'application/json'},body:JSON.stringify({title:'手工编辑'})});
  assert.ok(created.ok,await created.text());
  assert.equal((await call('read',{mode:'list'})).projects.length,2);
  const sourcePath=join(data,'demo.js');
  await writeFile(sourcePath,'// test-only source');
  const {id}=await call('create_mode',{title:'代码测试',skill:'只读参考',referenceCodes:[{sourcePath,description:'转场'}]});
  await rm(sourcePath);
  const mode=await call('mode',{modeId:id});
  const [copy]=mode.referenceCodes;
  assert.equal(await readFile(copy.path,'utf8'),'// test-only source');
  assert.match(mode.skill,/转场/);
  assert.doesNotMatch(mode.skill,/test-only source/);
  assert.equal(copy.files,undefined);
  const updated=await fetch(api+'update-mode',{method:'POST',headers:{'X-Cuebank':'1','Content-Type':'application/json'},body:JSON.stringify({modeId:id,referenceCodes:[{id:copy.id,description:'新的描述'}]})});
  assert.ok(updated.ok,await updated.text());
  assert.match((await call('mode',{modeId:id})).skill,/新的描述/);
  const archive=await fetch(api+'export-mode?id='+id);
  assert.equal(archive.status,200);
  assert.equal(Buffer.from(await archive.arrayBuffer()).subarray(0,2).toString(),'PK');
});
