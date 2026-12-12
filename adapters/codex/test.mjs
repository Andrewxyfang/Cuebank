import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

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
  assert.equal((await call('consult_design',{action:'info',projectId})).advisors.length,6);
  const created=await fetch(api+'projects',{method:'POST',headers:{'X-Cuebank':'1','Content-Type':'application/json'},body:JSON.stringify({title:'手工编辑'})});
  assert.ok(created.ok,await created.text());
  assert.equal((await call('read',{mode:'list'})).projects.length,2);
});
