"""WSL-only OCI paper scheduler. Every new session is isolated from broker access."""
import argparse
from datetime import date, datetime, timedelta
import fcntl
import os
from pathlib import Path
import subprocess
import sys
from tempfile import NamedTemporaryFile

from mi_service.store import KST, decode, encode, instant, local_day, now, require, connect, digest
from tools.agent_db import request
from tools.local_luna import decide, write
from tools.refresh_agent_references import check_reply, verify, window, SCOPES

ROOT=Path.home()/'.local/state/prism-agent-db1'
STATE=ROOT/'paper'
NODE=Path.home()/'.local/lib/node-v22.24.0/bin/node'


def save(path, value):
    path.parent.mkdir(mode=0o700,parents=True,exist_ok=True)
    with NamedTemporaryFile(dir=path.parent,delete=False) as f:
        f.write(encode(value).encode())
    os.replace(f.name,path)


def reader(endpoint, **query):
    code,mime,body=request(18787,'/api/'+endpoint,query=query)
    require(code==200 and mime=='application/json')
    return decode(body)


def evidence(root,target,cutoff):
    data=reader('intelligence/read',symbol='010060',origin='reference',track='daily_detailed',
                as_of=cutoff,**{'from':target})
    require(data['as_of']==cutoff and data['symbol']=='010060' and not data['missing_today'])
    inputs={}
    ids={}
    with connect(root/'local-feed/reference') as db:
        for kind,scope in SCOPES.items():
            row=decode((root/'local-feed/jobs'/f'{target}-{kind}.json').read_bytes())
            require(row['report_date']==target and row['phase']=='preopen')
            captured=instant(row['captured_at' if kind=='macro' else 'collected_at'])
            require(local_day(captured)==target and captured<=cutoff)
            record=db.execute("""SELECT id FROM summary WHERE source='WSL' AND day=? AND
                entity=? AND vintage=? AND quality='complete' AND inserted<=? AND captured=?""",
                (target,scope,digest(row),cutoff,captured)).fetchone()
            require(record)
            ids[scope]=record['id']
            if kind=='macro':
                inputs['FRED']=[{k:r.get(k) for k in ('id','value','unit','status','changePercent','observationDate')}
                                for r in row['indicators'] if r.get('value') is not None and r.get('observationDate')
                                and r['observationDate']<target]
                require(inputs['FRED'])
    check_reply(data,target,ids)
    for block in data['blocks']:
        require(block['market_date']==target and block['origin']!='reconstructed')
        inputs[block['scope']]=block['items']
    return inputs,ids


def fetch_day(d,opening,closing,client):
    from swing_insight.minute_simulator import continuous_session_last_minute
    bars=client.fetch_session_minute_bars('010060',d,opening=opening,closing=closing,strict_coverage=True)
    rows=[[b.time,b.open,b.high,b.low,b.close,b.volume] for b in bars
          if b.time<=continuous_session_last_minute(closing)]
    require(rows and rows[-1][0]==continuous_session_last_minute(closing))
    return rows


def minute_client():
    from swing_insight.kis_minutes import KISMinuteClient
    config=Path.home()/'.config/prism-kis/kis_devlp.yaml'
    require(not config.is_symlink() and config.stat().st_uid==os.getuid() and not config.stat().st_mode & 0o077)
    keys=decode(config.read_bytes())
    return KISMinuteClient(app_key=keys['my_app'],app_secret=keys['my_sec'])


def prices(target):
    from swing_insight.__main__ import _krx_minute_sessions
    schedule=_krx_minute_sessions(date(2026,9,11),date.fromisoformat(target)-timedelta(days=1))
    data=decode((STATE/'seed.json').read_bytes())
    by_date=dict(data['sessions'])
    require(data['ticker']=='010060' and data['version']==1 and max(by_date)<target)
    client=None
    sessions=[]
    for day,opening,closing in schedule:
        if day in by_date:
            sessions.append([day,by_date[day]])
            continue
        path=STATE/'prices'/f'{day}.json'
        if not path.exists():
            if client is None:
                client=minute_client()
            save(path,fetch_day(day,opening,closing,client))
        sessions.append([day,decode(path.read_bytes())])
    require(sessions[-1][0]==schedule[-1][0])
    # Preserve the full ledger across Policy Lab input windows.
    return dict(ticker='010060',version=1,validationStart=sessions[1][0],sessions=sessions)


def preview(data,previous,answer=None,ids=None):
    run=subprocess.run([NODE,'--no-warnings','tools/pointb_session.mjs'],
        input=encode(dict(dataset=data,previous=previous,answer=answer,ids=ids)).encode(),
        capture_output=True,check=True,timeout=25,env={'PATH':os.defpath})
    return decode(run.stdout)


def decision_window(at):
    return at.hour==8 and 40<=at.minute<50


def daily(target):
    require(decision_window(datetime.now(KST)))
    dest=STATE/'sessions'/target
    if (dest/'plan.json').exists():
        return 'ALREADY_SAVED'
    require(not dest.exists())
    checked=decode((STATE/'status'/target/'verify.json').read_bytes())
    require(checked['status']=='VERIFIED' and checked['date']==target)
    data=prices(target)
    previous={}
    for d,_ in data['sessions']:
        file=STATE/'sessions'/d/'plan.json'
        if file.exists():
            row=decode(file.read_bytes())
            require(row['date']==d and row['mode']=='PAPER_ONLY')
            previous[d]=dict(answer=row['answer'],ids=row['ids'])
            if 'sizing' in row:
                previous[d]['sizing']=row['sizing']
    inventory=preview(data,previous)
    cutoff=now()
    inputs,ids=evidence(ROOT,target,cutoff)
    require(checked['records']==ids)
    inputs['PRICE']=[dict(date=d,open=bars[0][1],high=max(b[2] for b in bars),
        low=min(b[3] for b in bars),last=bars[-1][4],volume=sum(b[5] for b in bars))
        for d,bars in data['sessions'][-30:]]
    inputs['CONTEXT']=dict(symbol='010060',name='OCI홀딩스',as_of=cutoff,inventory=inventory,
                           reference='직전 정규장 연속매매 마지막 분봉 가격입니다.')
    end=datetime.combine(date.fromisoformat(target),datetime.min.time(),KST).replace(hour=8,minute=50)
    remaining=int((end-datetime.now(KST)).total_seconds())-10
    require(remaining>0)
    answer=decide(dest,inputs,web=True,timeout=remaining)
    allowed=['PRICE','FRED']
    plan=preview(data,previous,answer,allowed)
    require(decision_window(datetime.now(KST)) and plan['decisionEligible'] is False)
    write(dest/'plan.json',dict(plan,date=target,answer=answer,ids=allowed,records=ids,
          asOf=cutoff,completed=now(),priceDigest=digest(data)))
    return 'PAPER_READY'


def perform(action,target,result):
    from tools.market_intelligence_calendar import sessions
    d=date.fromisoformat(target)
    if not sessions(d,d):
        return 'CLOSED'
    if action=='decision':
        return daily(target)
    require(window(action,datetime.now(KST)))
    if action=='collect':
        code,mime,raw=request(18787,'/api/collection/reference',
             data=encode(dict(target_date=target,symbol='010060')).encode())
        response=decode(raw)
        require(code==200 and mime=='application/json' and response['target_date']==target)
        require(response['status']=='COLLECTED' and response['decisionEligible'] is False)
        result['records']={k:v['id'] for k,v in response['records'].items()}
        return 'COLLECTED'
    verify(ROOT/'local-feed',target,18787)
    _,ids=evidence(ROOT,target,now())
    require(window('verify',datetime.now(KST)))
    result['records']=ids
    return 'VERIFIED'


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
        if path.exists() and decode(path.read_bytes())['status'] in ('COLLECTED','VERIFIED','PAPER_READY','ALREADY_SAVED'):
            print(target,action,'already completed')
            return
        result=dict(date=target,start=now(),status='RUNNING')
        save(path,result)
        try:
            result['status']=perform(action,target,result)
        except Exception as exc:
            result.update(status='FAILED',error=type(exc).__name__)
        result['end']=now()
        save(path,result)
        print(target,action,result['status'],result.get('error',''))
        return int(result['status']=='FAILED')


if __name__=='__main__':
    sys.exit(main())
