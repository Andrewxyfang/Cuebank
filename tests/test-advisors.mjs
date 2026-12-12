import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {CuebankStore} from '../src/core/store.js';
import {createDesignConsultations} from '../src/design/consultation.js';
import {modeSkillViews} from '../src/core/mode-skill.js';

test('parallel independent advisor histories, optional failure, restart and raw design', async()=>{
  const root=await mkdtemp(path.join(tmpdir(),'cuebank-advisors-'));
  const store=new CuebankStore(root);
  const mode={id:'demo',skill:'production',designSkill:'raw design\n',enginePath:'/engine',references:[{id:'ref'}]};

  const cache=new Map();
  let started=0,unlock;
  const both=new Promise(resolve=>{unlock=resolve;});
  const route=model=>({provider:'mock',model});
  const opts={store,modes:{getDefault:async()=>mode},createRuntime({directory}){
    if(!cache.has(directory))cache.set(directory,[]);
    const turns=cache.get(directory);
    return {history:async()=>({turns}),trajectory:async({consultationId})=>turns.find(r=>r.consultationId===consultationId),async ask(args){
      if(args.text==='first'){if(++started===2)unlock(); await both;}
      assert.equal((await args.loadSnapshot()).modeSkill,mode.designSkill);
      if(args.model.model==='b'&&args.text==='fail')throw new Error('mock failure');
      const reply=args.model.model+':'+turns.length;
      turns.push({consultationId:args.consultationId,reply,text:args.text});
      return {reply};
    }};
  }};
  let service=createDesignConsultations(opts);
  try {
    assert.equal(modeSkillViews(mode).designSkill,mode.designSkill);
    await service.setDefault(route('a'));
    store.snapshotDesignAdvisors=()=>service.snapshotTemplate();
    await service.setTemplate([{modelOverride:null},{modelOverride:route('b')}]);
    const {project:{id,designAdvisors:advisors}}=await store.createEmpty({title:'first'});
    const secondary=advisors[1].id;
    const first=await service.consult({projectId:id,text:'first',targetAdvisorIds:advisors.map(row=>row.id)},{signal:AbortSignal.timeout(2000)});
    assert.deepEqual(first.replies.map(r=>r.reply),['a:0','b:0']);
    assert.equal((await service.trajectory(id,first.replies[1].consultationId)).reply,'b:0');
    assert.deepEqual((await service.consult({projectId:id,text:'fail',targetAdvisorIds:advisors.map(row=>row.id)})).replies.map(r=>r.status),['completed','failed']);
    await service.setTemplate([{modelOverride:null}]);
    await service.setDefault(route('c'));
    const {project:next}=await store.createEmpty({title:'second'});
    assert.deepEqual(next.designAdvisors.map(row=>row.effectiveModel),[route('c')]);
    await service.close();
    service=createDesignConsultations(opts);
    assert.equal((await service.history(id,{advisorId:secondary})).turns.length,1);

    assert.deepEqual((await service.consult({projectId:id,text:'resume',targetAdvisorIds:advisors.map(row=>row.id)})).replies.map(r=>r.reply),['a:2','b:1']);
  } finally {await service.close();await rm(root,{recursive:true,force:true});}
});
