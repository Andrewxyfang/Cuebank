import assert from 'node:assert/strict';
import test from 'node:test';
import {compactContextRows,fullDesignContext,deltaDesignContext} from '../src/design/consultation.js';

const unpack=value=>Array.isArray(value)?value:value.rows.map(row=>Object.fromEntries(value.columns.map((key,i)=>[key,row[i]])));

test('full context preserves every beat, field and record including heterogeneous records',()=>{
  const beats=Array.from({length:249},(_,i)=>({timeMs:i*231.125,strong:i%4===0}));
  const marks=[{id:'A',description:'line\n1'},{id:'B',description:'line 2',reference:{audio:'audio/source.wav'}}];
  const snapshot={revision:1,modeSkill:'Full Skill',records:{beats,marks,lyrics:[],renders:[],annotations:[]}};
  const text=fullDesignContext(snapshot);
  const wire=JSON.parse(text.split('\n').at(-1));
  assert.deepEqual(unpack(wire.records.beats),beats);
  assert.deepEqual(wire.records.marks,marks);
  assert.deepEqual(wire.records.lyrics,[]);
  assert.match(text,/Full Skill/);
  assert.ok(JSON.stringify(wire.records.beats).length<JSON.stringify(beats).length/2);
  assert.deepEqual(snapshot.records.beats,beats);
  assert.deepEqual(compactContextRows([{a:0},{b:0}]),[{a:0},{b:0}]);
});

test('compact delta retains indexes, changes and deletions',()=>{
  const a={revision:1,records:{beats:[{timeMs:0,strong:false},{timeMs:1,strong:false},{timeMs:2,strong:true}]}};
  const b={revision:2,records:{beats:[{timeMs:0,strong:true},{timeMs:1,strong:true}]}};
  const text=deltaDesignContext(a,b);
  const {changes}=JSON.parse(text.split('\n')[1]);
  assert.deepEqual(unpack(changes.beats.updated),b.records.beats.map((entry,id)=>({id,entry})));
  assert.deepEqual(changes.beats.removed,[2]);
  assert.equal(deltaDesignContext(b,b),null);
});
