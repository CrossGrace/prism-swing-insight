"""Read from one query-only SQLite transaction. No transport imports."""
from datetime import datetime
from html import escape
import re

from ..store import KST, day, decode, local_day
from .live_review import eligible
from .intake import report_scope
from .core import EFFECTIVE_SQL, check, scopes, stamp


def snapshot(db, d, scope, mode, origin, t):
    """Select and verify the exact block visible to the reader."""
    row = db.execute("""SELECT * FROM db1_summaries WHERE day=? AND scope=? AND track=?
        AND origin=? AND cutoff<=? AND (origin='reconstructed' OR ready<=?)
        ORDER BY cutoff DESC,ready DESC,rowid DESC LIMIT 1""",(d,scope,mode,origin,t,t)).fetchone()
    if not row:
        return None, None, []
    body = decode(row['body'])
    claims = []
    for c in body['claims']:
        refs = db.execute(f"""SELECT {EFFECTIVE_SQL} AS effective,f.*,r.source,r.seen,r.available,r.published,r.origin,r.revision,p.checked
            FROM db1_evidence e JOIN db1_facts f ON f.id=e.fact JOIN db1_raw r ON r.id=f.raw
            LEFT JOIN db1_proofs p ON p.raw=f.raw
            WHERE snapshot=? AND claim=? ORDER BY effective,f.occurred,f.id""",(d if mode=='historical' else None,row['id'],c['id'])).fetchall()
        check(len(refs)==len(c['fact_ids']) and {r['id'] for r in refs}==set(c['fact_ids']) and all(
            r['scope']==scope and r['origin']==origin and
            (origin!='live' or (r['seen']<=row['ready'] and (not r['published'] or r['published']<=row['cutoff'])
             and eligible(r,decode(r['detail']),row['cutoff']))) and
            r['effective'] is not None and r['effective']<=row['cutoff'] for r in refs),
            'INVALID_EVIDENCE',503)
        details = [
            dict(source=r['source'],revision=r['revision'],fact_id=r['id'],event=r['event'],first_seen_at=r['seen'],
                 published_at=r['published'],available_at=r['available'],event_at=r['occurred'],
                 observation_date=r['observation'],**decode(r['detail'])) for r in refs]
        if c.get('omission_reason')=='same_event':
            for detail in details:
                detail.pop('text',None)
            if mode=='historical':
                # Collapse only repeated evidence for the exact same source and revision.
                unique = {}
                for detail in details:
                    key = tuple(detail[k] for k in ('source','revision','event_at','observation_date',
                                                     'value','unit','comparison'))
                    unique.setdefault(key,detail)
                details = list(unique.values())
        claims.append(dict(kind=c['kind'],topic=c['topic'],text=c['text'],details=details,
                           fact_ids=c['fact_ids'],omission_reason=c.get('omission_reason','none')))
    return row, body, claims


def intelligence(store, db, s, t, origin, q):
    date = local_day(t)
    start = day(q.get('from',date))
    track = q.get('track','both')
    check(start<=date and track in ('both','daily_detailed','historical'))
    registered = store.config.get('symbols',['010060','INDEX.KOSPI','INDEX.KOSDAQ'])
    check(s in registered,
          'NO_DATA',404)
    sessions = store.cal.between(start,date)
    check(len(sessions)<=366,'RANGE_LIMIT')
    wanted = [(r.date,'historical') for r in sessions if r.date<date and track!='daily_detailed']
    if track!='historical':
        wanted.append((date,'daily_detailed'))
    missing,blocks = [],[]
    for d,mode in wanted:
        for scope in scopes(s):
            row,body,claims = snapshot(db,d,scope,mode,origin,t)
            if not row:
                missing.append(f'{d}/{scope}/{mode}')
                continue
            if not row['previous'] and mode=='daily_detailed':
                missing.append(f'{d}/{scope}/PREVIOUS')
            missing.extend(body['missing_sources'])
            blocks.append(dict(market_date=d,scope=scope,track=mode,cutoff_at=row['cutoff'],
                               ready_at=row['ready'],snapshot_id=row['id'],claims=claims,
                               conflict_count=len(body['conflicts']),conflicts=body['conflicts']))
    check(blocks,'NO_DATA',404)
    stale = False
    if date not in store.config.get('due',{}):
        missing.append('CADENCE_UNKNOWN')
    for src,due in store.config.get('due',{}).get(date,{}).items():
        if due is None:
            continue
        due = stamp(due)
        shared = src!='kis' and report_scope(src)=='GLOBAL'
        if due<=t and not db.execute("""SELECT 1 FROM db1_attempts a JOIN db1_runs r ON a.id=r.id
            WHERE source=? AND a.finished IS NOT NULL AND a.finished BETWEEN ? AND ?
            AND a.status='DONE' AND json_extract(request,'$.target_date')=?
            AND (json_extract(request,'$.mode')='backfill')=?
            AND (? OR (EXISTS (SELECT 1 FROM json_each(request,'$.symbols') WHERE value=?)
                AND EXISTS (SELECT 1 FROM db1_pages p WHERE p.run=a.id AND p.source=a.source
                            AND p.page=a.page AND p.received BETWEEN ? AND ?)))
            AND (source!='kis' OR EXISTS (SELECT 1 FROM db1_inputs i JOIN db1_bars b ON b.id=i.raw
                WHERE i.run=a.id AND b.symbol=? AND b.written<=?))""",
            (src,due,t,date,origin=='reconstructed',shared,s,due,t,s,t)).fetchone():
            stale = True
            missing.append('OVERDUE/'+src)
    failures = [decode(r[0]) for r in db.execute("""SELECT h.error FROM db1_history h JOIN db1_runs r USING(id) WHERE
        h.finished<=? AND json_extract(request,'$.mode')!='validate' AND json_extract(request,'$.target_date')=?
        AND EXISTS (SELECT 1 FROM json_each(request,'$.symbols') WHERE value=?)
        AND (json_extract(request,'$.mode')='backfill')=? ORDER BY h.finished DESC,h.rowid DESC LIMIT 1""",
        (t,date,s,origin=='reconstructed')) if r[0]]
    return dict(blocks=blocks,count=len(blocks),missing=sorted(set(missing)),failures=failures,
                actual_range=[blocks[0]['market_date'],blocks[-1]['market_date']],
                snapshot_ids=[b['snapshot_id'] for b in blocks],
                last_success=max(b['ready_at'] for b in blocks),
                status='stale' if stale else 'partial' if missing or failures else 'complete')


def _claim_text(value):
    # Treat evidence as inline text, including image/link syntax in quoted titles.
    return re.sub(r'([\\\[\]*_`~|])', r'\\\1', escape(' '.join(value.splitlines()), quote=False))


def markdown(data):
    lines = [f"# {data['symbol']} · {data['as_of']} · {data['origin']} · {data['status']}"]
    retrospective = data['origin']=='reconstructed'
    if retrospective:
        local = datetime.fromisoformat(data['as_of']).astimezone(KST)
        lines.append(f"조회 기준 {local.isoformat()} (KST) · 사후 복원 자료입니다.")
    history = any(b['track']=='historical' for b in data['blocks'])
    for block in data['blocks']:
        heading = f"## {block['market_date']} {block['scope']} {block['track']}"
        if retrospective or history:
            heading += ' · 과거 일별 요약' if block['track']=='historical' else ' · 당일 상세'
        lines.append(heading)
        lines.append(f"기준 {block['cutoff_at']} / 게시 {block['ready_at']}")
        for c in block['claims']:
            if all(d.get('evidence_type')=='reviewed_excerpt' for d in c['details']):
                for i,d in enumerate(c['details']):
                    value = f"{d['value']}{d['spacing']}{d['unit']}" if d['value'] is not None else ''
                    falling = d.get('publisher')=='BLS' and value.startswith('-')
                    text = c['text'].replace('[수치]',value[1:] if falling else value)
                    if i==0 or c['omission_reason']!='same_event':
                        lines.append(f"- [{c['kind']}] {_claim_text(text)}")
                    if d.get('time_basis')=='fed_g17_available_v1':
                        lines.append(f"  - 연준 G.17 · 관측월 {d['observation_period']} · 복원 전용 "
                                     f"/ 공개 피드 3993 확인 상한 {d['known_by']} / 원문 게시 시각 미상 "
                                     f"/ 원문 수신 {d['first_seen_at']} / 피드 수신 {d['available_at']}")
                        continue
                    observation = (f"BLS 관측월 {d['observation_period']}" if d.get('publisher')=='BLS'
                                   else f"관측일 {d['observation_date']}")
                    timing = (f"공개 시각 미상 / 독립 보도 기준 상한 {d['known_by']} (복원 전용)"
                              if d.get('time_basis')=='independent_report_v1'
                              else f"사건 {d['event_at']} / 공개 {d['published_at']}")
                    lines.append(f"  - {d['market']} · {d['source']} · {d['comparison']} · "
                                 f"{observation} / {timing} / 확보 {d['available_at']}")
                    if falling:
                        lines.append(f"  - 전월 대비 {value}")
                    if d.get('verified_at'):
                        lines.append(f"  - 검색 {d['search_received_at']} / 원문 수신 {d['first_seen_at']} "
                                     f"/ 검증 {d['verified_at']}")
                continue
            text = c['text']
            if retrospective and len(c['details'])==1:
                d = c['details'][0]
                if (d['source']=='fred' and text==d.get('subject')
                        and d.get('value') is not None and d.get('unit')):
                    unit = '%' if d['unit'] in ('pct','percent','%') else ' '+d['unit']
                    text += f" {d['value']}{unit}"
            lines.append(f"- [{c['kind']}] {_claim_text(text)}")
            for d in c['details']:
                if d.get('evidence_type')=='oci_record_notice':
                    lines.append(f"  - OCI홀딩스 전자공고 79 {d['notice_date']} · KRX 내용 대조 · 사실 복원 전용 "
                                 f"/ 공개 시각 미상 / 확인 상한 {d['known_by']} / 자료 묶음 확인 {d['first_seen_at']}")
                    continue
                if d.get('evidence_type')=='policy_notice':
                    lines.append(f"  - GovInfo FR 2026-24863 · 미국 동부 발행일 {d['publication_date']} · 복원 이력 전용 "
                                 f"/ 공개 시각 미상 / 확인 상한 {d['known_by']} / 확보 {d['available_at']}")
                    continue
                value = f"{d['value']} {d['unit']}" if d['value'] is not None else ''
                revision = f" / 판본 {_claim_text(d['revision'])}" if value else ''
                lines.append(f"  - {d['source']} {d['observation_date'] or d['event_at'] or ''} "
                             f"{value} / 확보 {d['available_at']} / 비교 {_claim_text(d['comparison'])}{revision}")
                if retrospective and d['source']=='fred' and d.get('evidence_type')!='legacy_normalized':
                    lines.append(f"  - 공개 {d['published_at'] or '미상'} / 최초 수신 {d['first_seen_at']}")
                if d.get('evidence_type')=='legacy_normalized':
                    lines.append(f"  - 과거 정규화 자료 · 복원 전용 / 공개 {d['published_at']} "
                                 f"/ 판본 {d['revision']} / 가져온 시각 {d['imported_at']}")
    if data['missing'] and (retrospective or history):
        lines.append('## 조회 범위 누락')
    lines.extend(f'- 누락 {x}' for x in data['missing'])
    return ('\n'.join(lines)+'\n').encode()


def reference(store, root, s, t, q):
    """Historical display only. Never feed these unverified summaries into snapshot()."""
    from ..store import connect, lane
    from .intake import SECRET
    end = local_day(t)
    start = day(q.get('from',end))
    track = q.get('track','both')
    check(track in ('both','historical','daily_detailed') and start<=end and
          s in store.config.get('symbols',['010060']))
    blocks = []
    with connect(root) as legacy:
        check(lane(legacy)==store.lane,'LANE')
        rows = legacy.execute("""SELECT * FROM summary WHERE entity IN ('GLOBAL',?)
            AND day BETWEEN ? AND ? AND slot='daily' AND quality IN ('complete','partial')
            AND inserted<=? AND available<=? AND captured<=available
            ORDER BY day DESC,entity,available DESC,inserted DESC,id DESC LIMIT 401""",
            ('KR.'+s,start,end,t,t))
        seen = set()
        for index,row in enumerate(rows):
            check(index<400,'RANGE_LIMIT')
            key = row['day'],row['entity']
            mode = 'daily_detailed' if row['day']==end else 'historical'
            if key in seen or track not in ('both',mode):
                continue
            seen.add(key)
            content = decode(row['payload']).get('content')
            if isinstance(content,dict):
                content = content.get('items')
            items = []
            for part in content if isinstance(content,list) else []:
                if not isinstance(part,dict):
                    continue
                text = part.get('text') or part.get('summary')
                title = part.get('id','summary')
                if not isinstance(text,str) or not text.strip() or not isinstance(title,str) or SECRET.search(title+text):
                    continue
                items.append(dict(section=title,text=text))
            if items:
                blocks.append(dict(market_date=row['day'],scope=row['entity'],track=mode,
                                   id=row['id'],origin=row['origin'],available_at=row['available'],
                                   inserted_at=row['inserted'],items=items))
    check(blocks,'NO_DATA',404)
    return dict(status='partial',decisionEligible=False,blocks=blocks,
                missing_today=[e for e in ('GLOBAL','KR.'+s)
                               if not any(b['market_date']==end and b['scope']==e for b in blocks)])


def reference_markdown(data):
    lines = [f"# {data['symbol']} · {data['as_of']} · 보관 요약",
             "과거 참고 자료입니다. 당시 판단에 사용 가능했는지는 검증되지 않았습니다."]
    if data['missing_today']:
        lines.append("조회일 요약 없음 · "+', '.join(data['missing_today']))
    for b in data['blocks']:
        lines.extend(['',f"## {b['market_date']} · {b['scope']} · {b['origin']}",
                      f"자료 시각 {b['available_at']} / 저장 {b['inserted_at']}"])
        for item in b['items']:
            lines.extend(['','### '+_claim_text(item['section']),'',_claim_text(item['text'])])
    return ('\n'.join(lines)+'\n').encode()
