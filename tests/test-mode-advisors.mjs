import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdir,mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {CuebankStore} from '../src/core/store.js';
import {createDesignConsultations} from '../src/design/consultation.js';

const route=model=>({provider:'mock',model});
const id=seed=>`${seed}-0000-4000-8000-000000000000`;

function project(modeId, designAdvisors) {
  return {
    id:id('11111111'), title:'mode project', revision:1, durationMs:1000, modeId,
    tracks:[], marks:[], lyrics:[], beats:[], renders:[], annotations:[],
    ...(designAdvisors===undefined?{}:{designAdvisors}),
  };
}

function setup({mode, initial}) {
  const rootPromise=mkdtemp(path.join(tmpdir(),'cuebank-mode-advisors-'));
  return rootPromise.then(async root=>{
    const store=new CuebankStore(root);
    await mkdir(path.join(root,'projects',initial.id),{recursive:true});
    let current=structuredClone(initial);
    const calls=[];
    const runtimes=new Map();
    const createRuntime=({directory})=>{
      if(!runtimes.has(directory))runtimes.set(directory,[]);
      const turns=runtimes.get(directory);
      return {
        history:async()=>({turns}),
        trajectory:async({consultationId})=>turns.find(row=>row.consultationId===consultationId),
        ask:async args=>{
          const snapshot=await args.loadSnapshot();
          calls.push({args,snapshot});
          const reply=`${args.model.model}:${turns.length}`;
          turns.push({consultationId:args.consultationId,reply,text:args.text});
          return {reply};
        },
        close:async()=>{},
      };
    };
    const service=createDesignConsultations({store,modes:{read:async modeId=>{
      assert.equal(modeId,mode.id); return mode;
    },getDefault:async()=>mode},createRuntime,modeManaged:true,resolveModel:async model=>({inputModalities:['text'],model})});
    store.read=async()=>structuredClone(current);
    return {root,store,service,calls,setProject(value){current=structuredClone(value);}};
  });
}

test('mode-owned seats route by project mode and expose role skill plus named scope', async()=>{
  const mode={id:'mode-owned',designSkill:'legacy shared skill',designAdvisors:[
    {id:id('aaaaaaaa'),description:'Narrative role',tracks:['story'],skill:'narrative skill',modelOverride:route('narrative')},
    {id:id('bbbbbbbb'),description:'Visual role',tracks:['visual'],skill:'visual skill',modelOverride:route('visual')},
  ]};
  const initial=project(mode.id);
  const {root,service,calls}=await setup({mode,initial});
  try {
    const info=await service.info(initial.id);
    assert.deepEqual(info.advisors.filter(row=>row.active).map(({id,description,tracks,effectiveModel})=>({id,description,tracks,effectiveModel})),mode.designAdvisors.map(row=>({id:row.id,description:row.description,tracks:row.tracks,effectiveModel:row.modelOverride})));
    assert.equal(info.advisors[0].skill,undefined,'info must not expose full role Skill');
    const result=await service.consult({projectId:initial.id,text:'plan',targetAdvisorIds:mode.designAdvisors.map(row=>row.id)});
    assert.deepEqual(result.replies.map(row=>row.model),[route('narrative'),route('visual')]);
    const delivered=new Map(calls.map(({args,snapshot})=>[args.model.model,{skill:snapshot.modeSkill,scope:snapshot.advisorScope}]));
    assert.deepEqual(delivered,new Map([
      ['narrative',{skill:'narrative skill',scope:{tracks:['story']}}],
      ['visual',{skill:'visual skill',scope:{tracks:['visual']}}],
    ]));
  } finally {await service.close();await rm(root,{recursive:true,force:true});}
});

test('empty mode advisor config disables inherited legacy seats', async()=>{
  const mode={id:'mode-empty',designSkill:'unused',designAdvisors:[]};
  const legacy=[{id:'primary',active:true,description:'old',tracks:['old'],skill:'old skill',modelOverride:route('old'),effectiveModel:route('old')}];
  const initial=project(mode.id,legacy);
  const {root,service}=await setup({mode,initial});
  try {
    const info=await service.info(initial.id);
    assert.equal(info.advisors.filter(row=>row.active).length,0);
    await assert.rejects(()=>service.consult({projectId:initial.id,text:'x',targetAdvisorIds:[]}),error=>error.code==='NO_ACTIVE_ADVISORS');
  } finally {await service.close();await rm(root,{recursive:true,force:true});}
});

test('legacy rows remain visible but inactive when mode seats replace them, and removed seats archive after consultation', async()=>{
  const oldId=id('cccccccc');
  const newId=id('dddddddd');
  const mode={id:'mode-replaced',designSkill:'unused',designAdvisors:[{id:newId,description:'new',tracks:['new'],skill:'new skill',modelOverride:route('new')}]};
  const legacy=[{id:oldId,active:true,description:'old',tracks:['old'],skill:'old skill',modelOverride:route('old'),effectiveModel:route('old')}];
  const initial=project(mode.id,legacy);
  const {root,service,calls}=await setup({mode,initial});
  try {
    const info=await service.info(initial.id);
    const old=info.advisors.find(row=>row.id===oldId);
    assert.equal(old?.active,false);
    assert.equal(info.advisors.find(row=>row.id===newId)?.active,true);
    await service.consult({projectId:initial.id,text:'x',targetAdvisorIds:[newId]});
    assert.equal(calls.length,1);
    const after=await service.info(initial.id);
    assert.equal(after.advisors.find(row=>row.id===oldId)?.active,false);
    mode.designAdvisors=[];
    const archived=await service.history(initial.id,{advisorId:newId});
    assert.equal(archived.advisors.find(row=>row.id===newId)?.active,false);
    assert.equal(archived.turns.length,1);
    await assert.rejects(service.consult({projectId:initial.id,text:'x',targetAdvisorIds:[newId]}),{code:'NO_ACTIVE_ADVISORS'});
  } finally {await service.close();await rm(root,{recursive:true,force:true});}
});
