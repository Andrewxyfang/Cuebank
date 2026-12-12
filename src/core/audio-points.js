import {createHash} from 'node:crypto';

// Old projects could have beats without marks. Repeated read-only opens must agree on IDs.
function pointId(projectId,kind,timeMs) {
  const h=createHash('sha256').update(`${projectId}/${kind}/${timeMs}`).digest('hex');
  return `${h.slice(0,8)}-${h.slice(8,12)}-5${h.slice(13,16)}-8${h.slice(17,20)}-${h.slice(20,32)}`;
}
export function syncAudioPoints(project) {
  const old=new Map();
  for(const m of project.marks)if(m.kind==='节拍'&&m.beat===true)old.set(m.startMs,m.id);
  if(old.size){
    project.marks=project.marks.filter(m=>!(m.kind==='节拍'&&m.beat===true));
    if(!project.marks.some(m=>m.kind==='节拍'))project.tracks=project.tracks.filter(t=>t.kind!=='节拍');
  }
  for(const b of project.beats??[]) {
    b.id=old.get(b.timeMs)??b.id??pointId(project.id,'beat',b.timeMs);
    old.delete(b.timeMs);
  }
  if(old.size)throw new Error('自动节拍与音频时间不一致，无法无损转换');
  for(const e of project.lowEnergy??[])e.id??=pointId(project.id,'low',e.timeMs);
}
export function audioMark(point,beat) {
  return {id:point.id,kind:beat?'节拍':'低频能量',startMs:point.timeMs,endMs:point.timeMs,description:'',
    ...(beat?{beat:true,strong:point.strong}:{lowEnergy:true,value:point.value})};
}
export function audioRecord(project,id) {
  const beat=project.beats?.find(p=>p.id===id);
  if(beat)return audioMark(beat,true);
  const low=project.lowEnergy?.find(p=>p.id===id);
  if(low)return audioMark(low,false);
}
export function rangePoints(points=[],startMs,endMs) {
  // The arrays are sorted at ingestion. Use half-open intervals, even at the end of a selection.
  function lowerBound(time) {
    let l=0,r=points.length;
    while(l<r){const i=(l+r)>>>1;if(points[i].timeMs<time)l=i+1;else r=i;}
    return l;
  }
  return points.slice(lowerBound(startMs),lowerBound(endMs));
}
