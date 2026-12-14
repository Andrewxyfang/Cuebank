"""Create a text-only Cuebank review packet. Never include media, file paths, or project metadata."""
import json, sys
from pathlib import Path


def packet(p):
    rows=sorted(p['marks'],key=lambda m:(m['startMs'],m['endMs']))
    ids={m['id']:str(i+1) for i,m in enumerate(rows)}
    used = {key for m in rows for key in m.get('referenceRecordIds', [])}
    yield f"版本 {p['revision']}  总长 {p['durationMs']} ms。格式：编号 轨道 起止ms 引用编号 描述。"
    # Number by ID, not timestamp: a beat and an energy sample can coincide.
    for field, label in [('beats', '节拍（编号:毫秒，*为强拍）'),
                         ('lowEnergy', '低频能量（仅被引用点，编号:毫秒=值）')]:
        yield '音频 · ' + label
        ticks = []
        for point in sorted(p[field], key=lambda item: item['timeMs']):
            key = point['id']
            if field == 'lowEnergy' and key not in used:
                continue
            if key in ids:
                raise ValueError('普通记录与音频点 ID 必须全局唯一')
            ids[key] = str(len(ids) + 1)
            suffix = ('*' if point['strong'] else '') if field == 'beats' else f"={point['value']}"
            ticks.append(f"{ids[key]}:{point['timeMs']}{suffix}")
        for i in range(0,len(ticks),32):
            yield ' '.join(ticks[i:i+32])
    for m in rows:
        links=','.join(ids.get(x,'?') for x in m.get('referenceRecordIds',[]))
        yield f"{ids[m['id']]} {m['kind']} {m['startMs']}–{m['endMs']} [{links}] {m.get('description','')}"
    yield '歌词（仅核对节奏，不据此猜画面）'
    for l in p.get('lyrics',[]): yield f"{l['startMs']} {l['text']}"


if __name__=='__main__':
    import argparse
    parser=argparse.ArgumentParser()
    parser.add_argument('src',type=Path); parser.add_argument('dst',type=Path)
    parser.add_argument('--story-only',action='store_true')
    args=parser.parse_args()
    data=json.loads(args.src.read_text(encoding='utf-8-sig'))
    lines=packet(data)
    if args.story_only:
        lines=[f"版本 {data['revision']}  总长 {data['durationMs']} ms。"]
        lines.extend(f"{m['startMs']}–{m['endMs']} ms {m['description']}" for m in sorted(data['marks'],key=lambda m:m['startMs']) if m['kind']=='段落')
    with args.dst.open('x',encoding='utf-8') as out: out.write('\n'.join(lines)+'\n')
