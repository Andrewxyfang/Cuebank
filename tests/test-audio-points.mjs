import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm,readFile,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {randomUUID} from 'node:crypto';
import path from 'node:path';
import {definitions} from '../src/index.js';
import {CuebankStore} from '../src/core/store.js';
import {CuebankModes} from '../src/core/modes.js';
import {designSnapshot} from '../src/design/consultation.js';
function wav(){
 const n=12600,buf=Buffer.alloc(44+n*2);buf.write('RIFF');buf.writeUInt32LE(buf.length-8,4);buf.write('WAVEfmt ',8);buf.writeUInt32LE(16,16);buf.writeUInt16LE(1,20);buf.writeUInt16LE(1,22);buf.writeUInt32LE(12000,24);buf.writeUInt32LE(24000,28);buf.writeUInt16LE(2,32);buf.writeUInt16LE(16,34);buf.write('data',36);buf.writeUInt32LE(n*2,40);
 for(let i=1200;i<n;i++)buf.writeInt16LE(Math.round(22000*Math.sin(2*Math.PI*(i<6000?60:3000)*i/12000)),44+2*i);
 return buf;
}
async function prepare(t){
 const root=await mkdtemp(path.join(tmpdir(),'cb-low-'));
 t.after(async()=>{assert.equal(path.dirname(root),tmpdir());assert.ok(path.basename(root).startsWith('cb-low-'));await rm(root,{recursive:true,force:true});});
 const s=new CuebankStore(root),tools=Object.fromEntries(definitions(s).map(tool=>[tool.name,tool]));
 const {project}=await s.create('track.wav','Probe',wav());const projectId=project.id;
 return {s,root,tools,projectId,project,read:args=>tools.cuebank_read.execute({projectId,...args}),attach:args=>tools.cuebank_attach.execute({projectId,...args})};
}
const shot={kind:'动作',description:'抬手',startMs:110,endMs:330};
test('real upload and delayed attachment: 125 Hz low-pass RMS, 100ms left edges and partial tail',async t=>{
 const {s,tools,project:p}=await prepare(t);assert.equal(p.audioDurationMs,1050);assert.equal(p.lowEnergy.length,11);assert.equal(p.lowEnergy[0].value,0);assert(p.lowEnergy[2].value>p.lowEnergy[8].value*5);assert.equal(p.lowEnergy.at(-1).timeMs,1000);assert(p.beats.length>0);assert.deepEqual(p.tracks,[]);assert.deepEqual(p.marks,[]);
 const {projectId}=await tools.cuebank_create_project.execute({title:'empty'});const {project:q}=await s.addAudio({projectId,filename:'a.wav',source:async()=>wav()});assert.deepEqual(p.lowEnergy.map(e=>e.value),q.lowEnergy.map(e=>e.value));assert.notEqual(p.lowEnergy[0].id,q.lowEnergy[0].id);
});
test('segment and project never dump unrelated points; same-time IDs are independent and read-only',async t=>{
 const {s,read,attach,project:p,projectId}=await prepare(t);p.beats=[{timeMs:100,strong:true},{timeMs:200,strong:false}];await s.save(p);
 const r=await read({mode:'segment',startMs:100,endMs:200,includeTracks:['音频']});assert.equal(r.beats.length,1);assert.equal(r.lowEnergy.length,1);assert.equal(r.audioPath,s.audio(p).file);assert(!r.waveform&&!r.marks&&!r.lyrics);const a=r.beats[0].id,b=r.lowEnergy[0].id;assert.notEqual(a,b);
 const {mark}=await attach({...shot,referenceRecordIds:[a,b]});const q=await read({mode:'project'});assert.equal(q.counts.lowEnergy,11);assert.equal(q.counts.beats,2);assert(!q.beats&&!q.lowEnergy);assert.deepEqual(q.records[0].referenceRecordIds,[a,b]);
 assert.equal((await read({mode:'record',recordId:a})).mark.kind,'节拍');assert.equal((await read({mode:'record',recordId:b})).mark.value,p.lowEnergy[1].value);
 for(const id of [a,b]){await assert.rejects(s.edit({projectId,id,changes:{description:'x'}}),/只读/);await assert.rejects(s.remove({projectId,id}),/只读/)}
 await assert.rejects(attach({...shot,kind:'节拍'}),/自动/);await assert.rejects(attach({...shot,kind:'低频能量'}),/自动/);
 const snap=await designSnapshot(s,null,projectId);assert.deepEqual(snap.records.lowEnergy,[r.lowEnergy[0]]);
 const excluded=await read({mode:'segment',startMs:0,endMs:200,excludeTracks:['音频']});assert.deepEqual(excluded.beats,[]);assert.deepEqual(excluded.lowEnergy,[]);
 await s.edit({projectId,id:mark.id,changes:{referenceRecordIds:[b]}});assert.deepEqual((await s.read(projectId)).marks[0].referenceRecordIds,[b]);
});
test('legacy beats keep IDs, no synthetic track on read/save, portable import retains point links',async t=>{
 const {s,project:p,attach,read}=await prepare(t);const filename=path.join(s.dir(p.id),'project.json');const b=p.beats[0],id=randomUUID();p.beats.forEach(x=>delete x.id);p.marks=[{id,kind:'节拍',beat:true,startMs:b.timeMs,endMs:b.timeMs,description:'',strong:b.strong}];p.tracks=[{kind:'节拍'}];await writeFile(filename,JSON.stringify(p));const original=await readFile(filename);
 assert.equal((await read({mode:'record',recordId:id})).mark.strong,b.strong);assert.deepEqual(await readFile(filename),original);
 const referenceRecordIds=[id,p.lowEnergy[0].id];await attach({...shot,referenceRecordIds});const {project:q}=await s.importDirectory(s.dir(p.id));assert.deepEqual(q.tracks,[{kind:'动作'}]);assert.deepEqual(q.marks[0].referenceRecordIds,referenceRecordIds);assert.equal(q.beats[0].id,id);assert.deepEqual(p.lowEnergy,q.lowEnergy);
});
test('mode reference preserves local and out-of-range audio links, rebasing only points inside the window',async t=>{
 const {s,root,project:p,attach}=await prepare(t);const modes=new CuebankModes(root);await modes.init();const {id:modeId}=await modes.create({title:'Test',skillText:'# Test'});
 const tracks=[{name:'节拍',granularity:'每拍',description:'不再手建'}];
 await assert.rejects(modes.create({title:'invalid',skillText:'# Test',tracks}),/内建音频/);
 await assert.rejects(modes.update(modeId,{tracks}),/内建音频/);
 const referenceRecordIds=[p.lowEnergy[1].id,p.lowEnergy[8].id];await attach({...shot,referenceRecordIds});const {reference}=await modes.capture(s,{modeId,projectId:p.id,startMs:100,endMs:400});const {timeline:q}=await modes.readReference(modeId,reference.id);
 assert.deepEqual(q.lowEnergy.map(e=>e.timeMs),[0,100,200]);assert.equal(q.lowEnergy[0].id,referenceRecordIds[0]);assert.equal(q.marks.find(m=>m.id===referenceRecordIds[1]).linkedOnly,true);assert.deepEqual(q.marks.find(m=>m.kind==='动作').referenceRecordIds,referenceRecordIds);
});
