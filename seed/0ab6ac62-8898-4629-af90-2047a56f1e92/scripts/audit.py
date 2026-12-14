"""Read-only structural check of one local Cuebank project. No edits."""
import json, re, sys
from collections import Counter
from pathlib import Path


def audit(p):
    marks = p['marks']
    def span(m): return m['startMs'], m['endMs']
    def track(k): return sorted((m for m in marks if m['kind']==k),key=span)
    def refs(m): return set(m.get('referenceRecordIds', []))
    issues = []
    def warn(msg, m): issues.append(f"{msg} {span(m)} {m['id']}")
    counts = Counter(m['kind'] for m in marks)
    ordinary = {'素材', '画面', '动作', '段落'}
    if set(counts) != ordinary: issues.append('普通记录轨道集合异常')
    if 'tracks' in p and Counter(t['kind'] for t in p['tracks']) != Counter(ordinary):
        issues.append('普通轨道定义异常')

    # Keep the two point namespaces distinct even when their timeMs coincide.
    index = {}
    kinds_by_id = {}
    def register(item, kind):
        key = item.get('id')
        if not isinstance(key, str) or not key.strip():
            issues.append(f'缺少ID {kind}')
        elif key in index:
            issues.append(f'重复ID {key}')
        else:
            index[key] = item
            kinds_by_id[key] = kind
    for m in marks:
        register(m, m['kind'])
    duration = p.get('audioDurationMs') or p['durationMs']
    beats, energy = p.get('beats', []), p.get('lowEnergy', [])
    beat_times = []
    for point in beats:
        register(point, '节拍')
        time = point.get('timeMs')
        if type(time) is not int or not 0 <= time < duration or type(point.get('strong')) is not bool:
            issues.append(f"节拍异常 {point.get('id')}")
        else:
            beat_times.append(time)
    if len(energy) != (duration + 99) // 100:
        issues.append(f'低频能量格数异常 {len(energy)}')
    for i, point in enumerate(energy):
        register(point, '低频能量')
        time, value = point.get('timeMs'), point.get('value')
        if type(time) is not int or time != i * 100 or time >= duration:
            issues.append(f"低频能量时格异常 {point.get('id')}")
        if type(value) not in (int, float) or not 0 <= value <= 1:
            issues.append(f"低频能量值异常 {point.get('id')}")
    if not p.get('lyrics'): issues.append('未导入歌词')
    for line in p.get('lyrics',[]):
        if re.search(r'<[^<>]*\]|<[^<>]*$',line['text']): issues.append(f"歌词时间标签异常 {line['startMs']}")
    seen=set(); used=set(); cuts=Counter(); motions=Counter()
    continuous_points = 0
    for m in marks:
        a,b=span(m); k=m['kind']; r=refs(m); used.update(r)
        ref=m.get('reference') or {}
        if ref.get('video') or ref.get('image'): warn('禁止视觉附件',m)
        if not 0<=a<=b<=p['durationMs']: warn('越界',m)
        if k=='素材' and a!=b: warn('应为单点',m)
        if k in ('画面','段落') and a==b: warn('空区间',m)
        if not r.issubset(index) or m['id'] in r: warn('断链或自引',m)
        if len(r)!=len(m.get('referenceRecordIds', [])): warn('重复引用',m)
        key=(k,a,b,m.get('description','').strip())
        if key in seen: warn('重复记录',m)
        seen.add(key)
        kinds=Counter(kinds_by_id[i] for i in r if i in index)
        if k=='画面' and (not kinds['素材'] or set(kinds)-{'素材'}): warn('画面应仅引本镜素材',m)
        if k=='动作':
            is_cut=bool(re.match(r'跨镜|转场|衔接|切入',m['description'].strip()))
            shots=[index[i] for i in r if kinds_by_id.get(i)=='画面']
            if is_cut:
                if kinds['画面']!=1 or kinds['节拍']!=1 or set(kinds)-{'画面','节拍','低频能量'}:
                    warn('转场引用异常',m)
                for s in shots:
                    cuts[s['id']]+=1
                    if not a<=s['startMs']<=b: warn('衔接未触及目标起点',m)
                    # A continuous shot may itself be entered by a hard cut.
                    # Flag ambiguous point records for human review, never infer a duration.
                    text=m['description'].strip()
                    hard=bool(re.match(r'^(跨镜|转场|衔接|切入)[，,：:、。\s]*(硬切|跳切|直接切)',text))
                    gradual=re.match(r'^(跨镜|转场|衔接|切入)[，,：:、。\s]*(连续|叠化|渐变|淡入|淡出)',text)
                    if hard and a!=b: warn('硬切应为单点',m)
                    if a==b and not hard and (gradual or '连续镜段' in s.get('description','')):
                        continuous_points+=1
                        warn('复核连续交接仅记单点',m)
                    if beat_times and kinds['节拍']==1:
                        nearest=min(abs(time-s['startMs']) for time in beat_times)
                        time=next(index[i].get('timeMs') for i in r if kinds_by_id.get(i)=='节拍')
                        if type(time) is int and abs(time-s['startMs'])!=nearest: warn('核对非最近拍',m)
            else:
                if (len(shots)!=1 or not shots[0]['startMs']<=a<=b<=shots[0]['endMs']
                        or set(kinds)-{'画面','素材','节拍','低频能量'}):
                    warn('镜内动作引用或区间异常',m)
                for s in shots: motions[s['id']]+=1
    cursor=0; segments=track('段落'); shots=track('画面')
    for i,s in enumerate(shots):
        a,b=span(s)
        if a!=cursor: issues.append(f'画面缺口或重叠 {cursor}→{a}')
        cursor=b
        matches=[d for d in segments if d['startMs']<=a and b<=d['endMs']]
        if len(matches)!=1 or s['id'] not in refs(matches[0]): warn('画面归属异常',s)
        if not i and cuts[s['id']]: warn('首镜不应有入切',s)
        if i and cuts[s['id']]!=1: warn(f"衔接数={cuts[s['id']]}",s)
        if not motions[s['id']]: warn('核实是否全静止',s)
    if cursor!=p['durationMs']: issues.append(f"尾部未覆盖 {cursor}→{p['durationMs']}")
    cursor=0
    for d in segments:
        a,b=span(d)
        if a!=cursor: warn('段落缺口或重叠',d)
        cursor=b
        group=[s for s in shots if a<=s['startMs'] and s['endMs']<=b]
        if not group or group[0]['startMs']!=a or group[-1]['endMs']!=b: warn('段落边界异常',d)
        if d.get('referenceRecordIds',[])!=[s['id'] for s in group]: warn('段落画面引用或顺序异常',d)
    if cursor!=p['durationMs']: issues.append('段落尾部未覆盖')
    for m in track('素材'):
        if m['id'] not in used: warn('未引用素材',m)
    counts.update(beats=len(beats), lowEnergy=len(energy), continuousPoints=continuous_points)
    return dict(project=p['id'],revision=p['revision'],duration=p['durationMs'],lyrics=len(p.get('lyrics',[])),counts=counts,coverage=[span(s) for s in shots],issues=issues)


if __name__=='__main__':
    result=audit(json.loads(Path(sys.argv[1]).read_text(encoding='utf-8-sig')))
    if '--summary' in sys.argv: result['issues']=Counter(i.split(' ')[0] for i in result['issues'])
    print(json.dumps(result,ensure_ascii=False,indent=2))
