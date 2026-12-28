"""WSL-only OCI paper scheduler. Every new session is isolated from broker access."""
import argparse
from datetime import date, datetime
import fcntl
from http.client import HTTPException
import sqlite3
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import NamedTemporaryFile

from mi_service.dbv1.core import Store, check
from mi_service.store import KST, decode, encode, instant, local_day, now, require, connect, digest
from tools.agent_db import request
from tools.decision_model import WATCH_ROOT, selection as decision_model
from tools.local_luna import decide, write
from tools.swing_index_cache import CODES, read_closes
from mi_service.dbv1.read import reference_markdown
from tools.pointb_status import history_row
from tools.refresh_agent_references import EXPECTED, SCOPES, window

# Trading does not need these parts of the morning reference. The pre-open check decides with this same list.
OPTIONAL=frozenset(('GLOBAL/overnight','GLOBAL/events','GLOBAL/domestic','FRED'))
REFERENCE_ERRORS=(OSError,HTTPException,sqlite3.Error,ValueError,KeyError,TypeError,AttributeError)

ROOT=Path.home()/'.local/state/prism-agent-db1'
STATE=ROOT/'paper'
NODE=Path.home()/'.local/lib/node-v22.24.0/bin/node'


def save(path, value):
    path.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
    with NamedTemporaryFile(dir=path.parent,delete=False) as f:
        f.write(encode(value).encode())
    os.replace(f.name,path)


def calendar():
    """The stored opening days. The calendar library misses late openings and closed days such as 2027-07-19."""
    return Store(WATCH_ROOT/'market').cal


def reader(endpoint, **query):
    code,mime,body=request(18787,'/api/'+endpoint,query=query)
    require(code==200 and mime=='application/json')
    return decode(body)


def texts(scope,source):
    parts=source['content']
    if scope=='GLOBAL':
        parts=parts['items']
    return [dict(section=i['id'],text=i.get('text') or i.get('summary')) for i in parts
            if i.get('text') or i.get('summary')]


def missing_sections(target):
    """Name the reference sections not saved for today. None means unknown."""
    saved={}
    try:
        with connect(ROOT/'local-feed/reference') as db:
            for r in db.execute("""SELECT entity,payload FROM summary WHERE source='WSL' AND day=?
                    AND entity IN ('GLOBAL','KR.010060') ORDER BY inserted,id""",(target,)):
                saved[r['entity']]={i['section'] for i in texts(r['entity'],decode(r['payload']))}
    except REFERENCE_ERRORS:
        return None
    return [scope+'/'+s for scope,names in EXPECTED.items() for s in sorted(names-saved.get(scope,set()))]


def verified_block(db,root,b,target,prior,cutoff):
    day,scope=b['market_date'],b['scope']
    require(day in (target,prior) and scope in EXPECTED)
    today=day==target
    require(b['track']==('daily_detailed' if today else 'historical'))
    record=db.execute("""SELECT vintage,payload,captured FROM summary WHERE source='WSL' AND day=?
        AND entity=? AND id=? AND origin=? AND slot='daily' AND quality IN ('complete','partial')
        AND inserted=? AND available=? AND captured<=available AND available<=? AND inserted<=?""",
        (day,scope,b['id'],b['origin'],b['inserted_at'],b['available_at'],cutoff,cutoff)).fetchone()
    require(record)
    source=decode(record['payload'])
    items=texts(scope,source)
    sections={i['section'] for i in items}
    require(items and items==b['items'] and len(sections)==len(items) and sections<=EXPECTED[scope])
    if not today:
        return []
    require(source['phase']=='preopen' and b['origin']!='reconstructed' and local_day(record['captured'])==day)
    kind=next(k for k,v in SCOPES.items() if v==scope)
    job=decode((root/'local-feed/jobs'/f'{day}-{kind}.json').read_bytes())
    require(digest(job)==record['vintage'])
    if kind=='company':
        return []
    return [dict({k:r.get(k) for k in ('id','value','unit','status','changePercent','observationDate')},
                 source='FRED',received=r.get('capturedAt'))
            for r in job.get('indicators',[]) if r.get('value') is not None and r.get('observationDate')
            and r['observationDate']<target]


def evidence(root,target,prior,cutoff):
    """Read both representations at one cutoff. An unavailable reference cannot veto a decision."""
    info=dict(today=0,prior=0,priorDate=prior,mode='PRICE_ONLY')
    inputs,ids,blocks={},{},[]
    try:
        require(prior<target==local_day(cutoff))
        query=dict(symbol='010060',origin='reference',track='both',as_of=cutoff,**{'from':prior})
        code,mime,body=request(18787,'/api/intelligence/read',query=query)
        require(mime=='application/json')
        data=decode(body)
        if code==404 and data.get('error_code')=='NO_DATA':
            return {},{},dict(info,issue='NO_DATA')
        require(code==200)
        require(data['as_of']==cutoff and data['symbol']=='010060' and data['origin']=='reference'
                and data['decisionEligible'] is False and data['lane']=='archive')
        code,mime,body=request(18787,'/api/intelligence/read',query=dict(query,format='markdown'))
        require(code==200 and mime=='text/markdown' and body==reference_markdown(data))
        with connect(root/'local-feed/reference') as db:
            for b in data['blocks']:
                try:
                    fred=verified_block(db,root,b,target,prior,cutoff)
                    today=b['market_date']==target
                    key=b['scope'] if today else prior+'/'+b['scope']
                    require(key not in ids)
                except REFERENCE_ERRORS as exc:
                    info['issue']=type(exc).__name__
                    continue
                ids[key]=b['id']
                blocks.append(b)
                info['today' if today else 'prior']+=len(b['items'])
                if fred:
                    inputs['FRED']=fred
        if blocks:
            inputs['REFERENCE']=reference_markdown(dict(data,blocks=blocks,missing_today=[
                s for s in EXPECTED if s not in ids])).decode()
            info['mode']='REFERENCE'
    except REFERENCE_ERRORS as exc:
        return {},{},dict(today=0,prior=0,priorDate=prior,mode='PRICE_ONLY',issue=type(exc).__name__)
    return inputs,ids,info


def add_index_closes(inputs, info, cutoff, us_session):
    """Select each numeric input once, after validating the original reference and its digest."""
    cache = read_closes(os.environ.get('PRISM_DISPLAY_FRED_ROOT'), cutoff)
    fred = {item['id']:item for item in inputs.get('FRED', [])}
    rows, fallback = [], {}
    for key in CODES:
        old = fred.get(key)
        close = next((r for r in cache['series'][key]['rows'] if r['date'] <= us_session), None) if cache else None
        if not close or (old and (old['observationDate'] > close['date']
                         or (old['observationDate'] == close['date'] and close['source'] == 'FRED'))):
            fallback[key] = 'FRED' if old else 'MISSING'
            continue
        rows.append(dict(id=key, value=close['value'], unit='pt', source=close['source'],
                         observationDate=close['date'], received=close['received'],
                         status='current' if close['date'] == us_session else 'stale'))
        fred.pop(key, None)
    info['indexCloses'] = dict(asOf=cutoff, checkedAt=cache and cache['checkedAt'], rows=rows, fallback=fallback)
    if rows:
        inputs['INDEX_CLOSE'] = rows
        if fred:
            inputs['FRED'] = list(fred.values())
        else:
            inputs.pop('FRED', None)
        if 'REFERENCE' not in inputs:
            info['mode'] = 'PRICE_INDEX'


def fetch_day(d,opening,closing,client):
    from swing_insight.minute_simulator import continuous_session_last_minute
    bars=client.fetch_session_minute_bars('010060',d,opening=opening,closing=closing,strict_coverage=True)
    rows=[[b.time,b.open,b.high,b.low,b.close,b.volume] for b in bars
          if b.time<=continuous_session_last_minute(closing)]
    check(rows and rows[-1][0]==continuous_session_last_minute(closing),'MINUTES_INCOMPLETE')
    return rows


def minute_client():
    from swing_insight.kis_minutes import KISMinuteClient
    config=Path.home()/'.config/prism-kis/kis_devlp.yaml'
    require(not config.is_symlink() and config.stat().st_uid==os.getuid() and not config.stat().st_mode & 0o077)
    keys=decode(config.read_bytes())
    return KISMinuteClient(app_key=keys['my_app'],app_secret=keys['my_sec'])


def prices(target, *, local_previous=None):
    if local_previous is not None:
        # Exit-only path. The trading calendar supplies the exact prior session.
        require(date.fromisoformat(local_previous).isoformat() == local_previous < target)
        path=STATE/'prices'/f'{local_previous}.json'
        if path.exists():
            rows=decode(path.read_bytes())
        else:
            data=decode((STATE/'seed.json').read_bytes())
            check(data['ticker']=='010060' and data['version']==1,'SEED_INVALID')
            rows=dict(data['sessions'])[local_previous]
        return dict(ticker='010060',version=1,sessions=[[local_previous,rows]])
    schedule=[s for s in calendar().between('2026-09-11',target) if s.date<target]
    data=decode((STATE/'seed.json').read_bytes())
    by_date=dict(data['sessions'])
    check(data['ticker']=='010060' and data['version']==1 and max(by_date)<target,'SEED_INVALID')
    client=None
    sessions=[]
    for session in schedule:
        day=session.date
        if day in by_date:
            sessions.append([day,by_date[day]])
            continue
        path=STATE/'prices'/f'{day}.json'
        if not path.exists():
            if client is None:
                client=minute_client()
            opening,closing=(t.replace(':','')+'00' for t in (session.open,session.close))
            save(path,fetch_day(day,opening,closing,client))
        sessions.append([day,decode(path.read_bytes())])
    check(sessions[-1][0]==schedule[-1].date,'PREVIOUS_SESSION_MISSING')
    # Preserve the full ledger across Policy Lab input windows.
    return dict(ticker='010060',version=1,validationStart=sessions[1][0],sessions=sessions)


def preview(data,previous,answer=None,ids=None):
    run=subprocess.run([NODE,'--no-warnings','tools/pointb_session.mjs'],
        input=encode(dict(dataset=data,previous=previous,answer=answer,ids=ids)).encode(),
        capture_output=True,check=True,timeout=25,env={'PATH':os.defpath})
    return decode(run.stdout)


def decision_window(at):
    return at.hour==8 and 40<=at.minute<50


def daily(target,result=None,us_session=None):
    at=datetime.now(KST)
    check(decision_window(at) and at.date().isoformat()==target,'OUTSIDE_WINDOW')
    dest=STATE/'sessions'/target
    if (dest/'plan.json').exists():
        return 'ALREADY_SAVED'
    check(not dest.exists(),'SESSION_INCOMPLETE')
    data=prices(target)
    previous={}
    history=[]
    for d,_ in data['sessions']:
        file=STATE/'sessions'/d/'plan.json'
        if file.exists():
            row=decode(file.read_bytes())
            check(row['date']==d and row['mode']=='PAPER_ONLY','PREVIOUS_PLAN_INVALID')
            previous[d]=dict(answer=row['answer'],ids=row['ids'])
    for d in reversed(previous):
        log=history_row(STATE,STATE/'status'/d,datetime.now(KST))
        if d<target and 'action' in log:
            history.append(log)
            if len(history)==7:
                break
    inventory=preview(data,previous)
    cutoff=now()
    inputs,ids,info=evidence(ROOT,target,data['sessions'][-1][0],cutoff)
    if us_session is not None:
        add_index_closes(inputs, info, cutoff, us_session)
    inputs['PREVIOUS_DECISIONS']=history[::-1]
    info['history']=len(inputs['PREVIOUS_DECISIONS'])
    if result is not None:
        result.update(inputs=info,records=ids)
    inputs['PRICE']=[dict(date=d,open=bars[0][1],high=max(b[2] for b in bars),
        low=min(b[3] for b in bars),last=bars[-1][4],volume=sum(b[5] for b in bars))
        for d,bars in data['sessions'][-30:]]
    context = dict(info)
    if 'indexCloses' in context:
        context['indexFallback'] = context.pop('indexCloses')['fallback']
    inputs['CONTEXT']=dict(symbol='010060',name='OCI홀딩스',as_of=cutoff,inputs=context,inventory=inventory,
                           reference='직전 정규장 연속매매 마지막 분봉 가격입니다.')
    end=datetime.combine(date.fromisoformat(target),datetime.min.time(),KST).replace(hour=8,minute=50)
    remaining=int((end-datetime.now(KST)).total_seconds())-10
    check(remaining>0,'DEADLINE')
    web='REFERENCE' in inputs
    profile=decision_model(WATCH_ROOT,'010060')
    answer=decide(dest,inputs,model=profile['model'],effort=profile['effort'],web=web,timeout=remaining)
    check(web or answer['links']==[],'UNEXPECTED_LINKS')
    allowed=[key for key in ('PRICE','FRED','INDEX_CLOSE') if key in inputs]
    plan=preview(data,previous,answer,allowed)
    check(decision_window(datetime.now(KST)),'DEADLINE')
    require(plan['decisionEligible'] is False)
    write(dest/'plan.json',dict(plan,date=target,answer=answer,ids=allowed,records=ids,
          inputs=info,asOf=cutoff,completed=now(),priceDigest=digest(data),decisionModel=profile))
    return 'PAPER_READY'


def perform(action,target,result):
    cal=calendar()
    if not cal.session(target):
        return 'CLOSED'
    if action=='decision':
        from tools.market_intelligence_calendar import sessions
        d=date.fromisoformat(target)
        us=[r.get('usSession') for r in sessions(d,d)] or [None]
        return daily(target,result,us[0])
    check(window(action,datetime.now(KST)),'OUTSIDE_WINDOW')
    if action=='collect':
        code,mime,raw=request(18787,'/api/collection/reference',
             data=encode(dict(target_date=target,symbol='010060')).encode())
        check(mime=='application/json','UNEXPECTED_REPLY')
        response=decode(raw)
        if code!=200 or response['status']!='COLLECTED':
            result['missing']=missing_sections(target)
        check(code==200,response.get('error_code') or 'UNEXPECTED_REPLY')
        check(response['target_date']==target and response['decisionEligible'] is False,'UNEXPECTED_REPLY')
        result['records']={k:v['id'] for k,v in response['records'].items()}
        # Without optional parts alone it is a partial result. Any other gap, or an unknown one, stays a failure.
        if response['status']=='PARTIAL' and result['missing'] and set(result['missing'])<=OPTIONAL:
            return 'PARTIAL'
        check(response['status']=='COLLECTED','REFERENCE_'+response['status'])
        return 'COLLECTED'
    prior=[s.date for s in cal.sessions if s.date<target][-1]
    inputs,ids,info=evidence(ROOT,target,prior,now())
    check(window('verify',datetime.now(KST)),'OUTSIDE_WINDOW')
    result.update(records=ids,inputs=info)
    if info['today']==sum(map(len,EXPECTED.values())) and 'FRED' in inputs:
        return 'VERIFIED'
    result['missing']=missing_sections(target)
    if result['missing'] is not None and 'FRED' not in inputs:
        result['missing'].append('FRED')
    return 'PARTIAL' if ids else 'PRICE_ONLY'


def main():
    os.umask(0o077)
    parser=argparse.ArgumentParser()
    parser.add_argument('action',choices=['collect','verify','decision'])
    action=parser.parse_args().action
    target=datetime.now(KST).date().isoformat()
    STATE.mkdir(mode=0o700,exist_ok=True)
    require(not STATE.is_symlink() and not STATE.stat().st_mode & 0o077)
    path=STATE/'status'/target/(action+'.json')
    with (STATE/(action+'.lock')).open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        saved=decode(path.read_bytes())['status'] if path.exists() else None
        # A second start in the time of the collection may still get the absent part, as it does after a failure.
        again=action=='collect' and saved=='PARTIAL' and window(action,datetime.now(KST))
        if not again and saved in ('COLLECTED','VERIFIED','PARTIAL','PRICE_ONLY','PAPER_READY','ALREADY_SAVED'):
            print(target,action,'already completed')
            return
        result=dict(date=target,start=now(),status='RUNNING')
        save(path,result)
        try:
            result['status']=perform(action,target,result)
        except Exception as exc:
            # Keep only code-like messages. Free text could carry private details.
            code,name=str(exc),type(exc).__name__
            result.update(status='FAILED',error=name,
                          reason=code if re.fullmatch('[A-Z][A-Z0-9_]{2,63}',code) else name)
        result['end']=now()
        save(path,result)
        print(target,action,result['status'],result.get('reason',''),*(result.get('missing') or ()))
        return int(result['status']=='FAILED')


if __name__=='__main__':
    sys.exit(main())
