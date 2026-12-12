import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,writeFile,readdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {definitions} from '../src/index.js';
import {CuebankStore} from '../src/core/store.js';
const base={kind:'素材',description:'小人',startMs:0,endMs:0};
async function setup(t){
  const root=await mkdtemp(path.join(tmpdir(),'cue-batch-'));
  t.after(()=>{assert.equal(path.dirname(root),tmpdir());return rm(root,{recursive:true,force:true});});
  const store=new CuebankStore(root);
  const tools=Object.fromEntries(definitions(store).map(x=>[x.name,x]));
  const {projectId}=await tools.cuebank_create_project.execute({title:'test'});
  const save=store.save.bind(store); let saves=0;
  store.save=async p=>{saves++;return save(p)};
  return {root,store,projectId,saves:()=>saves,read:()=>store.read(projectId),attach:args=>tools.cuebank_attach.execute({projectId,...args}),update:args=>tools.cuebank_update.execute({projectId,...args})};
}
test('batch references, mixed update and single response',async t=>{
  const {attach,update,read,saves}=await setup(t);
  const {mark,revision}=await attach(base);
  const added=await attach({expectedRevision:revision,items:[{...base,key:'甲'},{...base,kind:'画面',endMs:800,referenceRecordIds:[mark.id,'$甲']}]});
  assert.equal(saves(),2);assert.equal(added.revision,revision+1);
  const [a,b]=added.results;assert.equal(a.key,'甲');assert.deepEqual((await read()).marks.at(-1).referenceRecordIds,[mark.id,a.id]);
  const result=await update({expectedRevision:added.revision,items:[{action:'edit-mark',id:b.id,changes:{referenceRecordIds:[]}},{action:'remove-mark',id:a.id},{action:'annotate',recordId:b.id,description:'note'},{action:'rename-project',title:'new'}]});
  assert.equal(saves(),3);assert.equal(result.revision,revision+2);assert.equal(result.title,'new');assert.equal((await read()).marks.length,2);
  const note=await update({action:'complete-annotation',id:result.results[2].id});assert.equal(note.annotation.state,'processed');
});
test('bad item, bad key, mixed shapes, conflicts roll back',async t=>{
  const {attach,update,read,saves}=await setup(t);const {mark}=await attach(base);const before=await read();
  for(const items of [[],[base,null],[base,{...base,projectId:'bad'}],[base,{...base,key:'x'},{...base,key:'x'}],[{...base,referenceRecordIds:['$missing']}],[base,{...base,startMs:1}],Array(501).fill(base)])await assert.rejects(attach({items}));
  await assert.rejects(attach({...base,items:[base]}));await assert.rejects(update({action:'remove-mark',items:[]}));
  await assert.rejects(update({items:[{action:'rename-project',title:'x'},{action:'remove-mark',id:'invalid'}]}),/items\[1\]/);
  await assert.rejects(update({items:[{action:'remove-mark',id:mark.id}],expectedRevision:1}),{status:409});
  assert.deepEqual(await read(),before);assert.equal(saves(),1);
});
test('media cleanup on abort and on superseded edit',async t=>{
  const {root,attach,update,store,projectId}=await setup(t);const image=path.join(root,'src.png');await writeFile(image,'test');
  const files=()=>readdir(path.join(store.dir(projectId),'attachments'));
  await assert.rejects(attach({items:[{...base,reference:{image}},{...base,endMs:-1}]}));assert.deepEqual(await files(),[]);
  const {mark:{id}}=await attach(base);await update({items:[{action:'edit-mark',id,changes:{reference:{image}}},{action:'edit-mark',id,changes:{reference:null}}]});assert.deepEqual(await files(),[]);
});
test('300 records save once and concurrent stale batch cannot overwrite',async t=>{
  const {attach,saves,read}=await setup(t);const expectedRevision=(await read()).revision;
  const batch=()=>attach({expectedRevision,items:Array(300).fill(base)});const results=await Promise.allSettled([batch(),batch()]);
  assert.equal(results.filter(r=>r.status==='fulfilled').length,1);assert.equal(results.find(r=>r.status==='rejected').reason.status,409);assert.equal(saves(),1);assert.equal((await read()).marks.length,300);
});
