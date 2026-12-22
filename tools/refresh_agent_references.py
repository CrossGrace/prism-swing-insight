"""WSL-only OCI reference collection and independent loopback readback."""
import argparse
from datetime import date, datetime
import fcntl
import os
from pathlib import Path
import subprocess
import sys

from mi_service.dbv1.intake import SECRET
from mi_service.imports import check_tree
from mi_service.store import (KST, connect, day, decode, digest, encode, instant, lane,
                              local_day, now, put, require)
from tools.agent_db import request
from tools.swing_index_cache import CODES, validate as validate_index

SCOPES = {'macro': 'GLOBAL', 'company': 'KR.010060'}
EXPECTED = {'GLOBAL': {'overnight', 'events', 'domestic'},
            'KR.010060': {'company', 'markets', 'sector', 'policy'}}


def window(action, at):
    return at.hour == 8 and (10 <= at.minute < 30 if action == 'collect' else 35 <= at.minute < 40)


def validate_archive(db):
    require(lane(db)=='archive')
    require(not db.execute("SELECT 1 FROM sqlite_master WHERE name='db1_config'").fetchone())


def publish(root, kind, target, row):
    """Only expose locally received editorial text. No live or sealed evidence."""
    scope = SCOPES[kind]
    require(day(row['report_date']) == target)
    check_tree(row, False, [])
    stock = kind == 'company'
    require(row.get('ticker') == ('010060' if stock else None))
    captured = instant(row['collected_at' if stock else 'captured_at'])
    received = now()
    require(target <= local_day(captured) and captured <= received)
    require(row['phase'] in ('late','preopen','reconstructed'))
    if target < local_day(captured):
        require(row['phase']=='reconstructed')
    content = row['sections'] if stock else row['executive_summary']
    items = content if stock else content['items']
    require(isinstance(items,list) and 0 < len(items) <= len(EXPECTED[scope]))
    available = set()
    supplied = {i['id'] for i in row.get('indicators',[]) if i.get('value') is not None}
    # Independent closes are never FRED observations or historical evidence.
    closes = set()
    if not stock and 'indexCloses' in content:
        index = content['indexCloses']
        require(row['phase'] != 'reconstructed' and local_day(instant(index['asOf'])) == target
                and instant(index['asOf']) <= captured)
        if index['rows']:
            series = {code:dict(rows=[], error='unavailable') for code in CODES}
            for entry in index['rows']:
                key = entry['id']
                require(key in CODES and key not in closes and day(entry['observationDate']) < target)
                raw = dict(date=entry['observationDate'], value=entry['value'],
                           source=entry['source'], received=entry['received'])
                series[key] = dict(rows=[raw], error=None)
                closes.add(key)
            validate_index(dict(version=1, checkedAt=index['checkedAt'], series=series),
                           datetime.fromisoformat(instant(index['asOf'])))
    for item in items:
        section = item['id']
        require(section in EXPECTED[scope] and section not in available)
        text = item.get('summary' if stock else 'text')
        if not text:
            continue
        require(isinstance(text,str) and text.strip() and not SECRET.search(text))
        sources = item.get('sources',[])
        index_ids = item.get('indexIds', [])
        require(isinstance(index_ids,list) and set(index_ids) <= closes
                and not closes.intersection(item.get('indicatorIds',[])))
        require(sources or (section=='overnight' and (index_ids or supplied.intersection(item.get('indicatorIds',[])))))
        for source in sources:
            require(source['url'] and source['title'])
            if source.get('date'):
                require(day(source['date']) <= target)
            if source.get('publishedAt'):
                published = instant(source['publishedAt'])
                require(published <= captured and local_day(published) <= target)
        available.add(section)
    require(available)
    # Source dates are labels, never times of availability. The reference becomes
    # visible only after local receipt and commit, even when re-importing an old job.
    with connect(root,write=True) as db, db:
        validate_archive(db)
        return put(db,'summary',scope,target,'WSL',digest(row),
                   'reconstructed' if row['phase']=='reconstructed' else 'late',
                   captured,received,dict(content=content,phase=row['phase']),
                   quality='complete' if available==EXPECTED[scope] else 'partial')


def collect(state, session, node):
    target = day(session['date'])
    with connect(state/'reference') as db:
        validate_archive(db)
    jobs = state/'jobs'
    require(not jobs.is_symlink())
    jobs.mkdir(mode=0o700,exist_ok=True)
    require(not jobs.stat().st_mode & 0o077)
    failed = []
    for kind in SCOPES:
        prefix = jobs/(target+'-'+kind)
        saved = prefix.with_suffix('.json')
        try:
            if not saved.exists():
                require(not prefix.with_suffix('.claim').exists() and not prefix.with_suffix('.response').exists())
                env = {k:os.environ[k] for k in ('FRED_API_KEY','PERPLEXITY_API_KEY')}
                if kind == 'macro' and os.environ.get('PRISM_DISPLAY_FRED_ROOT'):
                    env['PRISM_DISPLAY_FRED_ROOT'] = os.environ['PRISM_DISPLAY_FRED_ROOT']
                child = subprocess.run([node,'--no-warnings',str(Path(__file__).with_name('agent_reference.mjs')),
                                        kind,str(prefix)],input=encode(session).encode(),
                                       stdout=subprocess.PIPE,timeout=150,check=True,
                                       env=env)
                row = decode(child.stdout)
                with saved.open('xb') as f:
                    f.write(encode(row).encode())
            require(not saved.is_symlink() and saved.stat().st_size<=1048576)
            count = publish(state/'reference',kind,target,decode(saved.read_bytes()))
            print(target,kind,'inserted',count)
        except (subprocess.SubprocessError,OSError,ValueError,TypeError,KeyError) as exc:
            print(target,kind,'failed',type(exc).__name__,file=sys.stderr)
            failed.append(kind)
    require(not failed)


def check_reply(data, target, ids):
    require(data['origin']=='reference' and data['decisionEligible'] is False)
    blocks = {b['scope']:b for b in data['blocks'] if b['market_date']==target}
    require(set(ids)==set(blocks)==set(EXPECTED))
    for scope, expected in EXPECTED.items():
        block = blocks[scope]
        require(block['id']==ids[scope])
        sections = {i['section'] for i in block['items'] if i['text'].strip()}
        print(target,scope,'items',len(sections),'missing',sorted(expected-sections))
        require(sections==expected)


def verify(state, target, port):
    with connect(state/'reference') as db:
        ids = dict(db.execute("""SELECT entity,id FROM summary WHERE source='WSL' AND day=?
                                ORDER BY inserted""",(target,)))
    cutoff = now()
    for fmt in ('json','markdown'):
        code,mime,body = request(port,'/api/intelligence/read',query={
            'symbol':'010060','from':target,'as_of':cutoff,'origin':'reference','format':fmt})
        require(code==200)
        if fmt=='json':
            require(mime=='application/json')
            result = decode(body)
            check_reply(result,target,ids)
        else:
            require(mime=='text/markdown' and all(
                ('## '+target+' · '+scope+' · ').encode() in body for scope in EXPECTED))
    print(target,'verified',cutoff)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('action',choices=['collect','verify'])
    parser.add_argument('--state',type=Path,required=True)
    parser.add_argument('--date',type=date.fromisoformat)
    parser.add_argument('--node',default='node')
    parser.add_argument('--port',type=int,default=18787)
    args = parser.parse_args()
    at = datetime.now(KST)
    target = args.date or at.date()
    require(target<=at.date() and not args.state.is_symlink() and not args.state.stat().st_mode & 0o077)
    from tools.market_intelligence_calendar import sessions
    selected = sessions(target,target)
    if not selected:
        print(target,'KRX closed')
        return
    require(args.date or window(args.action,datetime.now(KST)))
    if args.action=='verify':
        verify(args.state,target.isoformat(),args.port)
        require(args.date or window('verify',datetime.now(KST)))
    else:
        with (args.state/'collector.lock').open('a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX | fcntl.LOCK_NB)
            collect(args.state,selected[0],args.node)


if __name__=='__main__':
    main()
