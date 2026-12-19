"""Local watchlist operations. No account access, orders or implicit model calls."""
import argparse
from contextlib import closing
from datetime import datetime
import fcntl
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
from mi_service.store import KST, now
from tools.pointb_local import ROOT, save
from tools.watch_prices import HOME

REPLAY = HOME.parent/'prism-pointb-pattern-20261219'/'loops'
REGISTRY = HOME/'symbols.json'


def read(path):
    return json.loads(path.read_bytes()) if path.is_file() else {}


def active():
    items = read(REGISTRY)
    if not items or not all(re.fullmatch('[0-9]{6}', k) and isinstance(v, str) and v.strip()
                            for k, v in items.items()):
        raise ValueError('INVALID_WATCHLIST')
    return items


def sync(symbols, repair=False):
    cmd = [sys.executable,'-B','-m','tools.watch_prices','sync',*symbols]
    subprocess.run(cmd + (['--repair'] if repair else []),check=True)


def add(ticker, name):
    if not re.fullmatch('[0-9]{6}',ticker) or not name.strip() or len(name)>50:
        raise ValueError('IDENTITY')
    with (HOME/'registry.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        reg = active() if REGISTRY.exists() else {}
        if reg.get(ticker,name)!=name or name in set(reg.values()) and ticker not in reg:
            raise ValueError('IDENTITY_CONFLICT')
        sync([ticker])
        reg[ticker] = name
        save(REGISTRY,reg)
        diagnose(ticker)


def diagnose(ticker):
    from dataclasses import asdict
    from tools.watch_prices import Store, prices, local_time, labels
    from swing_insight.minute_simulator import MinuteBar, replay_minutes
    from swing_insight.simulator import ReplayPolicy
    store=Store(HOME/'market')
    at=now()
    expected=[s for s in store.cal.sessions if s.close_at<=at][-2:]
    bars={s.date:[] for s in expected}
    for row in prices(store,ticker,'1m',at):
        start=local_time(row['start'])
        day=start.date().isoformat()
        if day in bars:
            fields=json.loads(row['ohlcv'])
            bars[day].append(MinuteBar(day,start.strftime('%H%M%S'),
                *(float(fields[k]) for k in ('open','high','low','close','volume'))))
    result=dict(ticker=ticker,mode='MINUTE_DIAGNOSTIC',decisionEligible=False,
                dates=list(bars),status='INSUFFICIENT')
    if len(expected)==2 and all([b.time for b in bars[s.date]]==labels(s,at) for s in expected):
        policy=ReplayPolicy(45,2,3,5,3,10,20,10)
        result.update(replay_minutes(list(bars.values()), policy),policy=asdict(policy))
    save(HOME/ticker/'diagnostic.json',result)
    print(ticker,result['status'])


def verify_copy(src, dest):
    with closing(sqlite3.connect(src.as_uri()+'?mode=ro',uri=True,timeout=3)) as db:
        with closing(sqlite3.connect(dest)) as copy:
            db.backup(copy)
            # The private backup must be a standalone snapshot including the live WAL.
            if copy.execute('pragma journal_mode=delete').fetchone()[0]!='delete':
                raise ValueError('BACKUP_NOT_STANDALONE')
    with closing(sqlite3.connect(dest.as_uri()+'?mode=ro',uri=True)) as restored:
        if restored.execute('PRAGMA integrity_check').fetchall()!=[('ok',)] or restored.execute(
                'PRAGMA foreign_key_check').fetchone():
            raise ValueError('RESTORE_FAILED')


def checksum(file):
    with file.open('rb') as stream:
        h=hashlib.sha256()
        for chunk in iter(lambda:stream.read(1024*1024), b''):
            h.update(chunk)
        return h.hexdigest()


def backup():
    root = HOME/'backups'
    root.mkdir(exist_ok=True, mode=0o700)
    out = root/datetime.now(KST).strftime('%Y%m%d-%H%M%S')
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        d = Path(tmp)/'set'
        d.mkdir()
        for name,src in [('prices',HOME/'market'),('reference',ROOT/'local-feed/reference'),
                         ('legacy',ROOT/'archive')]:
            verify_copy(src/'mi.sqlite3', d/(name+'.sqlite'))
        paths = [(HOME, 'watch', ['symbols.json',*active()]),(ROOT,'db1',['paper']),
                 (REPLAY,'r3',['active.json','audit.json','latest.json'])]
        with tarfile.open(d/'records.tar.gz','w:gz',compresslevel=2) as archive:
            for base,label,names in paths:
                for name in names:
                    item=base/name
                    for file in sorted(item.rglob('*.json')) if item.is_dir() else [item]:
                        if file.is_file() and not file.is_symlink() and file.resolve().is_relative_to(base):
                            archive.add(file,arcname=str(Path(label)/file.relative_to(base)),recursive=False)
        with tarfile.open(d/'records.tar.gz') as archive:
            for entry in archive:
                json.load(archive.extractfile(entry))
        manifest={f.name:checksum(f) for f in d.iterdir()}
        save(d/'manifest.json',manifest)
        d.rename(out)
    # Only rotate complete backup sets created by this tool.
    for old in sorted(root.glob('????????-??????'))[:-7]:
        if old.is_symlink() or not re.fullmatch(r'\d{8}-\d{6}',old.name):
            continue
        names={'prices.sqlite','legacy.sqlite','reference.sqlite','records.tar.gz','manifest.json'}
        if old.is_dir() and {p.name for p in old.iterdir()}==names and set(read(old/'manifest.json'))==names-{'manifest.json'}:
            for f in old.iterdir():
                f.unlink()
            old.rmdir()
    print('BACKUP_VERIFIED',out.name)


def status():
    result={}
    for ticker,name in active().items():
        t=HOME/ticker
        prices=read(t/'prices.json')
        company=read(t/'company.json')
        sim=read(t/'simulation.json')
        result[ticker]=dict(name=name,price=prices.get('status','MISSING'),as_of=prices.get('as_of'),
                            lastAttempt=prices.get('lastAttempt'),calendarThrough=prices.get('calendarThrough'),
                            close=prices.get('daily',{}).get('closeStatus'),lastDaily=prices.get('daily',{}).get('through'),lastMinute=prices.get('minute',{}).get('through'),
                            gaps=prices.get('minute',{}).get('gaps'),patterns=prices.get('patterns'),
                            company=company.get('report_date'),simulation=sim.get('status'),verified=sim.get('completed'))
    return result


def preopen(at):
    day=at.date().isoformat()
    src=HOME/'market/mi.sqlite3'
    with closing(sqlite3.connect(src.as_uri()+'?mode=ro',uri=True)) as db:
        cfg=json.loads(db.execute('SELECT calendar FROM db1_config').fetchone()[0])
        ok=db.execute('pragma quick_check').fetchone()==('ok',)
    sessions=[s['date'] for s in cfg['sessions']]
    if day not in sessions:
        return dict(date=day,status='CLOSED' if sessions[0]<day<sessions[-1] else 'CALENDAR_UNKNOWN')
    prev=max(x for x in sessions if x<day)
    prices=read(HOME/'010060/prices.json')
    paper=ROOT/'paper'
    def step(action):
        data=read(paper/'status'/day/(action+'.json'))
        return data if data.get('date')==day else {}
    plan=read(paper/'sessions'/day/'plan.json')
    v=step('verify')
    r=read(REPLAY/'latest.json')
    inv=plan.get('inventory',{})
    checks={
        'integrity':ok,
        'daily':prices.get('daily',{}).get('through')==prev and prices['daily'].get('sma121') is not None,
        'regular_close':prices.get('daily',{}).get('closeVerified') is True,
        'minute':prices.get('minute',{}).get('through')==prev and not prices['minute'].get('gapDays',{}).get(prev),
        'fresh':prices.get('symbol')=='010060' and prices.get('status') in ('READY','PARTIAL')
                and prices.get('lastAttempt',{}).get('status')!='ERROR'
                and datetime.fromisoformat(prices['as_of']).astimezone(KST).date()==at.date(),
        'patterns':all(prices.get('patterns',{}).get(i,{}).get('status') in ('matched','no_match')
                       for i in ('1d','1w')),
        'collect':step('collect').get('status')=='COLLECTED',
        'verified':v.get('status')=='VERIFIED' and bool(v.get('records')) and v['records']==plan.get('records'),
        'paper':step('decision').get('status') in ('PAPER_READY','ALREADY_SAVED') and plan.get('mode')=='PAPER_ONLY'
            and plan.get('decisionEligible') is False and plan.get('date')==day
            and at.replace(hour=8,minute=40,second=0,microsecond=0)<=datetime.fromisoformat(plan['completed'])<
            at.replace(hour=8,minute=50,second=0,microsecond=0),
        'inventory':all(k in inv and inv[k]>=0 and inv[k]==plan.get('seed',{}).get(k) for k in ('cash','shares')),
        'r3':r.get('policy')=='OCI-20261219-R3' and r.get('mode')=='PAPER_ONLY' and r.get('decisionEligible') is False
            and r.get('date')==day and r.get('status')=='PREOPEN',
    }
    return dict(date=day,previous=prev,status='PAPER_CHECKED' if all(checks.values()) else 'HOLD',
                checks=checks,decisionEligible=False,automaticPolicy='Point B',comparison='R3')


def main():
    os.umask(0o077)
    parser=argparse.ArgumentParser()
    sub=parser.add_subparsers(dest='cmd',required=True)
    a=sub.add_parser('add')
    a.add_argument('ticker')
    a.add_argument('name')
    sub.add_parser('diagnose').add_argument('ticker')
    for action in ['sync','repair','backup','status','preopen']:
        sub.add_parser(action)
    args=parser.parse_args()
    if args.cmd=='status':
        print(json.dumps(status(),ensure_ascii=False))
        return
    HOME.mkdir(parents=True,exist_ok=True,mode=0o700)
    if HOME.is_symlink() or HOME.stat().st_uid!=os.getuid() or HOME.stat().st_mode&0o077:
        raise ValueError('PRIVATE_ROOT_REQUIRED')
    if args.cmd=='add':
        add(args.ticker,args.name)
    elif args.cmd=='diagnose':
        if args.ticker not in active():
            raise ValueError('UNKNOWN_SYMBOL')
        diagnose(args.ticker)
    elif args.cmd=='backup':
        backup()
    elif args.cmd=='preopen':
        report=preopen(datetime.now(KST))
        print(json.dumps(report))
        save(HOME/'checks'/(report['date']+'.json'),report)
        return int(report['status'] not in ('CLOSED','PAPER_CHECKED'))
    else:
        sync(list(active()),args.cmd=='repair')


if __name__=='__main__':
    sys.exit(main())
