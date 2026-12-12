import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

// The client is a DSH module-loader artifact. Isolate only its pure timeline math;
// don't execute the factory or create React/DOM substitutes.
const source=await readFile(new URL('../src/client.js',import.meta.url),'utf8');
function section(from,to){
  const start=source.indexOf(from),end=source.indexOf(to,start);
  assert.ok(start>=0&&end>start,from);
  return source.slice(start,end);
}
const {audioKind,audioIndex,audioPointKey,audioPaths,hitAudio,selectedReferencePaths,trackName}=Function(`"use strict";
  ${section('const audioKind=', 'function markPayload(')}
  ${section('const clamp = (v, max)', 'function time(ms,')}
  ${section('const rulerHeight=', 'function readTrackDisplay(')}
  return {audioKind,audioIndex,audioPointKey,audioPaths,hitAudio,selectedReferencePaths,trackName};
`)();

test('same time, independent beat and RMS hit targets and two distinct arrow endpoints',()=>{
  const mark={kind:'画面',id:'A',referenceRecordIds:['B','E']};
  const project={marks:[mark],beats:[{id:'B',timeMs:500,strong:true}],lowEnergy:[{id:'E',timeMs:500,value:.21}]};
  const index=audioIndex(project);
  assert.equal(index.peak,.21);
  assert.equal(hitAudio(index,500,10,.5).id,'B');
  assert.equal(hitAudio(index,500,27,.5).id,'E');
  assert.equal(hitAudio(index,500,74,.5),null);
  assert.equal(index.incoming.get('E')[0],mark);
  const links=id=>selectedReferencePaths(project.marks,id,[{items:[{mark,left:20,width:60}]}],500,true,false,false,index,1000);
  assert.equal(links('A').length,2);
  assert.match(links('E')[0].path,/H 250 V 55$/);
  assert.match(links('B')[0].path,/H 250 V 38$/);
  assert.equal(project.marks.length,1);
});

test('legacy beat marks supply IDs, anonymous beats stay anonymous, linked-only points stay off the plot',()=>{
  const index=audioIndex({beats:[{timeMs:0,strong:true},{timeMs:800}],marks:[
    {kind:'节拍',id:'old',beat:true,startMs:0},{kind:'节拍',id:'mark',beat:true,startMs:400},
    {kind:'低频能量',id:'outside',lowEnergy:true,linkedOnly:true,origin:{startMs:8500}},
    {kind:'音频',id:'note',description:'试听'}]});
  assert.deepEqual(index.beats.map(p=>p.id),['old','mark',undefined]);
  assert.equal(index.byId.get(audioPointKey(index.beats[2])),index.beats[2]);
  assert.equal(index.byId.get('outside').linkedOnly,true);
  assert.equal(index.energy.length,0);
  assert.equal(index.byId.get('note').description,'试听');
  assert.equal(trackName('音频',x=>x),'audioNotes');
  assert.deepEqual(['音频','节拍','低频能量'].map(audioKind),[false,true,true]);
  assert.equal(audioIndex({waveform:[1]}).beats.length,0);
});

test('long audio retains subpixel transients and bounds SVG work to visible columns',()=>{
  const index=audioIndex({lowEnergy:Array.from({length:36000},(_,i)=>({id:`E${i}`,timeMs:i*100,value:i===12345?.2:0}))});
  const overview=audioPaths(index,1/3600,0,1000);
  assert.equal(overview.dots,'');
  assert.ok(overview.curve.split('L').length<=2000);
  assert.match(overview.curve,/,27L/);
  assert.equal(hitAudio(index,1235000,27,1/3600).id,'E12345');
  const detail=audioPaths(index,.1,123440,123460);
  assert.match(detail.curve,/10,27/);
  assert.equal(detail.dots.split('M').length-1,4);
  assert.doesNotMatch(audioPaths(audioIndex({lowEnergy:[{timeMs:0,value:0}]}),1,0,100).curve,/NaN|Infinity/);
});
