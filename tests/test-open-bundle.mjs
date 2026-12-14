import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join,dirname,basename} from 'node:path';
import {createServer} from 'node:http';
import {execFileSync} from 'node:child_process';
import {ffmpegExecutable} from '../src/core/ffmpeg.js';
import {apply,prefix} from '../index.js';

const expectedTools=['cuebank_mode','cuebank_create_mode','cuebank_create_project','cuebank_read','cuebank_attach','cuebank_update','cuebank_delete_project','cuebank_consult_design','cuebank_submit_render'];

// Exercise the package entry with isolated registrations and real local project files.
// No DSH credentials, provider calls, real user projects or browser are required.
test('open bundle: nine tools, two Skills, clean startup and portable design project',async t=>{
  const folder=await mkdtemp(join(tmpdir(),'cb-open-bundle-'));
  const dataDir=join(folder,'data');
  const hooks=[],tools=new Map(),skills=new Map();
  const register=map=>row=>{assert(!map.has(row.name));map.set(row.name,row);return ()=>map.delete(row.name);};
  let route,origin,server;
  const ctx={tools:{register:register(tools)},skills:{register:register(skills)},
    webServer:{getOrigin:()=>origin,register:r=>{route=r;return ()=>{route=null;};}},
    effect(fn){hooks.push(fn());},inject(names,callback){assert.deepEqual(names,['skills']);callback(ctx);}};
  t.after(async()=>{
    if(server?.listening)await new Promise(resolve=>server.close(resolve));
    for(const close of hooks.reverse())await close?.();
    assert.equal(dirname(folder),tmpdir());assert(basename(folder).startsWith('cb-open-bundle-'));
    await rm(folder,{recursive:true,force:true});
  });
  apply(ctx,{dataDir});
  assert.deepEqual([...tools.keys()].sort(),[...expectedTools].sort());
  assert.deepEqual([...skills.keys()].sort(),['create-cuebank-mode','cuebank-video-workflow']);
  assert.equal(route.path,'/api/cuebank-open');assert.equal(route.path,prefix);
  server=createServer(route.handler);await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  origin=`http://127.0.0.1:${server.address().port}`;
  const call=(name,args)=>tools.get('cuebank_'+name).execute(args);
  const request=async (path,body)=>{
    const response=await fetch(origin+prefix+path,body?{method:'POST',headers:{'X-Cuebank':'1','content-type':Buffer.isBuffer(body)?'application/zip':'application/json'},body:Buffer.isBuffer(body)?body:JSON.stringify(body)}:{});
    if(!response.ok)throw new Error(`${response.status} ${await response.text()}`);
    return response;
  };
  const screenshot=await request('/project-timeline.png');
  assert.equal(screenshot.headers.get('content-type'),'image/png');
  assert.deepEqual(Buffer.from(await screenshot.arrayBuffer()),await readFile(new URL('../src/assets/project-timeline.png',import.meta.url)));
  const modes=await (await request('/modes')).json();
  assert.equal(modes.modes.length,2);
  assert.equal((await call('mode',{})).title,'MV动画原创');
  assert.deepEqual((await call('read',{mode:'list'})).projects,[]);
  const {projectId}=await call('create_project',{title:'Original'});
  const info=await call('consult_design',{projectId,action:'info'});
  assert.equal(info.advisors.length,2);assert(info.advisors.every(a=>a.hasSkill&&a.capabilities.status==='unconfigured'));
  const {results}=await call('attach',{projectId,items:[
    {kind:'素材',startMs:0,endMs:0,description:'星',key:'shape'},
    {kind:'画面',startMs:0,endMs:800,description:'夜色',referenceRecordIds:['$shape']},
  ]});
  await call('update',{projectId,action:'annotate',recordId:results[1].id,description:'检查星的位置'});
  // An externally produced render can be reviewed and transported with the project.
  const videoPath=join(folder,'fixture.mp4');
  execFileSync(ffmpegExecutable('ffmpeg'),['-v','error','-f','lavfi','-i','color=black:size=64x64:rate=10:duration=0.5','-c:v','mpeg4',videoPath],{timeout:15000,stdio:'ignore'});
  const {render}=await call('submit_render',{projectId,startMs:100,videoPath});
  assert.equal(render.endMs,600);
  await call('update',{projectId,action:'annotate',recordId:render.id,description:'外部成片批注'});
  const album=Buffer.from(await (await request('/export-project?id='+projectId)).arrayBuffer());
  const {project}=await (await request('/import-project',album)).json();
  assert.notEqual(project.id,projectId);
  const clip=await call('read',{projectId:project.id,mode:'record',recordId:render.id});
  assert.equal(clip.annotations[0].description,'外部成片批注');
  assert.deepEqual(await readFile(clip.render.videoPath),await readFile(videoPath));
  const r=await call('read',{projectId:project.id,mode:'record',recordId:results[1].id});
  assert.deepEqual(r.mark.referenceRecordIds,[results[0].id]);assert.equal(r.annotations.length,1);
  const analysis=modes.modes.find(m=>m.title==='视频解析');assert(analysis);
  await request('/default-mode',{modeId:analysis.id});
  const next=await call('create_project',{title:'Analysis'});
  assert.equal(next.modeId,analysis.id);
  assert.equal((await call('consult_design',{projectId:next.projectId,action:'info'})).advisors.length,0);
  assert.equal((await call('consult_design',{projectId,action:'info'})).advisors.length,2);
  const file=join(folder,'note.png');await writeFile(file,Buffer.from('test fixture'));
  const {mark}=await call('attach',{projectId:project.id,kind:'参考',description:'本地文件',startMs:0,endMs:0,reference:{image:file}});
  assert.equal((await readFile(join(dataDir,'projects',project.id,mark.reference.image))).toString(),'test fixture');
});
