"""Local watchlist operations. No account access, orders or implicit model calls."""
import argparse
from contextlib import closing, ExitStack
from datetime import datetime
import fcntl
import hashlib
import http.client
import io
import json
import os
from pathlib import Path
import re
import shutil
import sqlite3
import subprocess
import sys
import tarfile
import tempfile
from mi_service.locate import left, locate, move, register, symbols
from mi_service.store import KST, now
from tools.db1 import BORN
from tools.pointb_local import ROOT, save
from tools.watch_prices import HOME

REPLAY = HOME.parent/'prism-pointb-pattern-20261219'/'loops'
REGISTRY = HOME/'symbols.json'
LEGACY_FILES = frozenset({'prices.sqlite', 'legacy.sqlite', 'reference.sqlite', 'records.tar.gz'})
BACKUP_FILES = LEGACY_FILES | {'ledger.tar.gz', 'flows.sqlite', 'minutes.sqlite'}
# Stores outside DB1 that a PC has only once they were used: the policies of tools.swing_policy, and the past news
# rebuilt by research/swing_news, which no program can collect a second time.
EXTRA = {'policy': 'prism-swing-policy/policy.sqlite3', 'news': 'prism-swing-news-reconstructed/reconstructed.sqlite3'}
LATER_FILES = frozenset(name+'.sqlite' for name in [*BORN, *EXTRA])
OTHER_LEDGER = re.compile(r'ledger-[0-9]{6}\.tar\.gz')       # the live folder of another stock than OCI
# Text files of other jobs, copied as they are. The set also goes to a disk without private permissions: add only
# folders without a key, an approval, an account amount or an order.
NIGHT = Path.home()/'prism-night'
COPIED = {'state': ('prism-r5', 'prism-kis-titles', 'prism-display-fred'), 'night': ('results', 'cards')}
TEXT = {'.json', '.md', '.py', '.mjs', '.txt'}


def read(path):
    return json.loads(path.read_bytes()) if path.is_file() else {}


def unasked(ticker, day, minute):
    """Minutes a finished day still lacks. One nobody traded in is no gap: a collection asked up to the last minute,
    did not get it, and that last minute itself is stored."""
    asked = read(HOME/ticker/'minute-attempts.json').get(day)
    empty = asked and (asked[1] == minute['last'] if minute['through'] == day else asked[0] > day)
    return 0 if empty else minute['gapDays'].get(day, 0)


def active():
    items = symbols(REGISTRY)
    if not items or not all(re.fullmatch('[0-9]{6}', k) and isinstance(v, str) and v.strip()
                            for k, v in items.items()):
        raise ValueError('INVALID_WATCHLIST')
    return items


def sync(symbols, repair=False, issuer=None):
    cmd = [sys.executable,'-B','-m','tools.watch_prices','sync',*symbols]
    if issuer:
        cmd.extend(['--issuer',issuer])
    subprocess.run(cmd + (['--repair'] if repair else []),check=True)


def add(ticker, name):
    from research.swing.universe import TARGETS
    if ticker in TARGETS:
        raise ValueError('RESEARCH_ONLY')
    if not re.fullmatch('[0-9]{6}',ticker) or not name.strip() or len(name)>50 or re.search(r'[\x00-\x1f]',name):
        raise ValueError('IDENTITY')
    with (HOME/'registry.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX)
        reg = active() if REGISTRY.exists() else {}
        if ticker in left(REGISTRY):
            raise ValueError('LEFT_SYMBOL')       # its records exist: `return` brings it back
        if reg.get(ticker,name)!=name or name in set(reg.values()) and ticker not in reg:
            raise ValueError('IDENTITY_CONFLICT')
        if ticker not in reg:
            sync([ticker],issuer=name)
        else:
            sync([ticker])
        reg[ticker] = name
        save(REGISTRY,reg)
        register(REGISTRY,reg)
        diagnose(ticker)


def leave(ticker, back=False):
    """Stop watching a stock from today, or watch it again. Nothing is deleted and no job is started or stopped here."""
    with (HOME/'registry.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        # A stock with a live folder may hold shares, and its orders need the prices of the watchlist.
        if not back and (ticker == '010060' or (HOME.parent/('prism-live-'+ticker)).exists()):
            raise ValueError('LIVE_SYMBOL')
        move(REGISTRY, ticker, None if back else datetime.now(KST).date().isoformat())
        save(REGISTRY, active())
    print(ticker, 'WATCH' if back else 'LEFT')
    from tools.selected_paper import SYMBOLS
    if ticker in SYMBOLS:
        print('이제 다음 타이머를 직접', '켜' if back else '꺼', '주십시오:',
              *(f'prism-paper-{job}@{ticker}.timer' for job in ('morning', 'cover')))


def diagnose(ticker):
    from dataclasses import asdict
    from tools.watch_prices import Store, prices, local_time, labels
    from swing_insight.minute_simulator import MinuteBar, replay_minutes
    from tools.watch_paper import POLICY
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
        policy=POLICY
        result.update(replay_minutes(list(bars.values()), policy),policy=asdict(policy))
    save(HOME/ticker/'diagnostic.json',result)
    print(ticker,result['status'])


def verify_copy(src, dest, *, kind=None):
    if os.path.lexists(dest):
        raise ValueError('BACKUP_EXISTS')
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
        if kind == 'flows':
            if restored.execute('PRAGMA application_id').fetchone()[0] != 0x50464c57:
                raise ValueError('FLOW_ARCHIVE_REQUIRED')
            restored.execute('SELECT 1 FROM observations LIMIT 1')
        if kind == 'minutes':
            row = restored.execute('SELECT calendar FROM db1_config').fetchone()
            if not row or json.loads(row[0]).get('minute_research') != 1:
                raise ValueError('MINUTE_ARCHIVE_REQUIRED')
            restored.execute('SELECT 1 FROM db1_bars LIMIT 1')


def checksum(file):
    with file.open('rb') as stream:
        h=hashlib.sha256()
        for chunk in iter(lambda:stream.read(1024*1024), b''):
            h.update(chunk)
        return h.hexdigest()


def verified_backup(folder):
    if not folder or folder.is_symlink() or not folder.is_dir():
        return False
    try:
        files = list(folder.iterdir())
        names = {f.name for f in files}
        if any(f.is_symlink() or not f.is_file() for f in files):
            return False
        manifest = read(folder/'manifest.json')
        # A set can lack the ledger of one stock that could not be copied, but never all of them.
        others = {name for name in manifest if OTHER_LEDGER.fullmatch(name)}
        needed = BACKUP_FILES-({'ledger.tar.gz'} if others else set())
        return (isinstance(manifest, dict)
                and (set(manifest) == LEGACY_FILES or needed <= set(manifest)-others <= BACKUP_FILES | LATER_FILES)
                and names == set(manifest) | {'manifest.json'}
                and all(checksum(folder/name) == sha for name, sha in manifest.items()))
    except (OSError, ValueError):
        return False


def _private(folder):
    if (folder.is_symlink() or folder.resolve() != folder or not folder.is_dir()
            or folder.stat().st_uid != os.getuid() or folder.stat().st_mode & 0o077):
        raise ValueError('PRIVATE_ROOT_REQUIRED')


def retire_backups(root):
    # Leave unknown, modified, incomplete and colliding sets exactly where they are.
    complete = 0
    for old in sorted(root.glob('????????-??????'), reverse=True):
        if not re.fullmatch(r'[0-9]{8}-[0-9]{6}', old.name) or not verified_backup(old):
            continue
        complete += 1
        if complete <= 7:
            continue
        retired = root/'retired'
        retired.mkdir(mode=0o700, exist_ok=True)
        _private(retired)
        if not os.path.lexists(retired/old.name):
            old.rename(retired/old.name)


def _ledger_copy(source, dest):
    from tools.swing_live_ledger import read_lines
    _private(source)
    with ExitStack() as locks:
        for name in ('run.lock', 'preflight.lock'):
            path = source/name
            if path.is_symlink() or not path.is_file():
                raise ValueError('LEDGER_LOCK')
            lock = locks.enter_context(path.open('rb'))
            fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
        # Approval and readiness files must never become restorable trading permissions.
        files = [source/'practice-broker.json']
        for day in sorted(source.iterdir()):
            if re.fullmatch(r'[0-9]{4}-[0-9]{2}-[0-9]{2}', day.name):
                _private(day)
                if (day/'order-refs.jsonl').exists() and not (day/'events.jsonl').exists():
                    raise ValueError('MISSING_EVENTS')
                files.extend(day/name for name in ('events.jsonl', 'order-refs.jsonl',
                                                   'preflight.json', 'status.json'))
        expected = {}
        with tarfile.open(dest, 'x:gz', compresslevel=2) as archive:
            for path in files:
                if not os.path.lexists(path):
                    continue
                if path.is_symlink() or not path.is_file() or path.stat().st_nlink != 1:
                    raise ValueError('LEDGER_PATH')
                if path.suffix == '.jsonl':
                    rows, torn = read_lines(path)
                    if torn or (path.name == 'events.jsonl' and
                                any(row['seq'] != i for i, row in enumerate(rows, 1))):
                        raise ValueError('LEDGER_INCOMPLETE')
                else:
                    read(path)
                name = str(path.relative_to(source))
                expected[name] = checksum(path)
                info = archive.gettarinfo(str(path), arcname=name)
                info.mode = 0o600
                with path.open('rb') as data:
                    archive.addfile(info, data)
    if not any(name.endswith('/events.jsonl') for name in expected):
        raise ValueError('EMPTY_LEDGER')
    with tarfile.open(dest) as archive:
        actual = {item.name: hashlib.sha256(archive.extractfile(item).read()).hexdigest()
                  for item in archive if item.isfile()}
    if actual != expected:
        raise ValueError('LEDGER_RESTORE_FAILED')


def _ledgers():
    """{name in the set: live folder}: OCI, and every other stock that has a ledger."""
    from tools.swing_live_ledger import books
    root = HOME.parent
    found = {'ledger.tar.gz': root/'prism-live-oci'}
    for folder in sorted(root.glob('prism-live-*')):
        ticker = folder.name.removeprefix('prism-live-')
        if not re.fullmatch('[0-9]{6}', ticker):
            continue
        try:
            used = any(True for _ in books(folder))
        except OSError:
            used = True         # _ledger_copy() says what is wrong
        if used:
            found[f'ledger-{ticker}.tar.gz'] = folder
    return found


def _copy_ledgers(target):
    """The names of the copies, and the first error. A damaged ledger must not cost the other stocks their backup."""
    ledgers, copied, error = _ledgers(), [], None
    for name, source in ledgers.items():
        try:
            _ledger_copy(source, target/name)
            copied.append(name)
        except Exception as exc:
            if len(ledgers) == 1:
                raise
            (target/name).unlink(missing_ok=True)
            print('LEDGER_NOT_COPIED', name, type(exc).__name__)
            error = error or exc
    if not copied:
        raise error
    return copied, error


def ledger_missing(name):
    """Whether this set lacks the ledger of a stock that had one before that day. Never with OCI alone."""
    from tools.swing_live_ledger import books
    day, ledgers = f'{name[:4]}-{name[4:6]}-{name[6:8]}', _ledgers()
    copied = read(HOME/'backups'/name/'manifest.json') if len(ledgers) > 1 else ledgers
    return any(file not in copied and any(True for _ in books(folder, before=day)) for file, folder in ledgers.items())


def _copy_texts(archive):
    """{name in the archive: hash}. The bytes are read first: a file that grows meanwhile cannot break the archive."""
    copied = {}
    for label, base in (('state', HOME.parent), ('night', NIGHT)):
        for path in sorted(path for name in COPIED[label] for path in (base/name).rglob('*')):
            if path.suffix in TEXT and path.is_file() and not path.is_symlink() and path.resolve().is_relative_to(base):
                raw = path.read_bytes()
                info = tarfile.TarInfo(str(Path(label)/path.relative_to(base)))
                info.size, info.mode, info.mtime = len(raw), 0o600, int(path.stat().st_mtime)
                archive.addfile(info, io.BytesIO(raw))
                copied[info.name] = hashlib.sha256(raw).hexdigest()
    return copied


def backup(root=None):
    root = root or HOME/'backups'
    root.mkdir(exist_ok=True, mode=0o700)
    _private(root)
    databases = {'prices': locate(HOME/'market/mi.sqlite3'), 'reference': ROOT/'local-feed/reference/mi.sqlite3',
                 'legacy': ROOT/'archive/mi.sqlite3', 'flows': locate(HOME.parent/'prism-feed/flows.sqlite3'),
                 'minutes': locate(HOME.parent/'prism-minute-archive/market/mi.sqlite3')}
    databases.update({name: ROOT/file for name, file in BORN.items() if (ROOT/file).is_file()})
    databases.update({name: HOME.parent/file for name, file in EXTRA.items() if (HOME.parent/file).is_file()})
    for path in databases.values():
        if path.resolve() != path or not path.is_file() or path.stat().st_size == 0:
            raise ValueError('INVALID_BACKUP_SOURCE')
    if shutil.disk_usage(root).free < sum(p.stat().st_size for p in databases.values()) + 64*1024**2:
        raise ValueError('BACKUP_SPACE')
    out = root/datetime.now(KST).strftime('%Y%m%d-%H%M%S')
    with tempfile.TemporaryDirectory(dir=root) as tmp:
        d = Path(tmp)/'set'
        d.mkdir(mode=0o700)
        ledgers, broken = _copy_ledgers(d)
        for name, src in databases.items():
            verify_copy(src, d/(name+'.sqlite'), kind=name)
        paths = [(HOME, 'watch', ['symbols.json',*active(),*left(REGISTRY)]),(ROOT,'db1',['paper','registry.json','unified.json']),
                 (REPLAY,'r3',['active.json','audit.json','latest.json'])]
        with tarfile.open(d/'records.tar.gz','w:gz',compresslevel=2) as archive:
            for base,label,names in paths:
                for name in names:
                    item=base/name
                    files=sorted(item.rglob('*.json')) if item.is_dir() else [item]
                    if label=='watch' and item.is_dir():
                        for suffix in ('*.claim','*.response'):
                            files.extend(sorted((item/'company-history').glob(suffix)))
                    for file in files:
                        if file.is_file() and not file.is_symlink() and file.resolve().is_relative_to(base):
                            archive.add(file,arcname=str(Path(label)/file.relative_to(base)),recursive=False)
            copied = _copy_texts(archive)
        with tarfile.open(d/'records.tar.gz') as archive:
            for entry in archive:
                raw = archive.extractfile(entry).read()
                if entry.name not in copied:
                    json.loads(raw)
                elif hashlib.sha256(raw).hexdigest() != copied.pop(entry.name):
                    raise ValueError('RECORDS_DIFFER')
        if copied:
            raise ValueError('RECORDS_MISSING')
        manifest={f.name:checksum(f) for f in d.iterdir()}
        save(d/'manifest.json',manifest)
        if set(manifest) != {name+'.sqlite' for name in databases} | {'records.tar.gz', *ledgers} \
                or not verified_backup(d) or os.path.lexists(out):
            raise ValueError('BACKUP_PUBLICATION')
        d.rename(out)
    retire_backups(root)
    print('BACKUP_VERIFIED',out.name)
    if broken:
        raise broken        # so that the job fails and somebody is told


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
                            dailyReplay=read(t/'daily-replay.json').get('status'),
                            company=company.get('report_date'),simulation=sim.get('status'),verified=sim.get('completed'))
    return result


def audit(at):
    """Reconcile the published status with independent database reads and the latest backup."""
    from tools.watch_prices import Store, daily_due, latest_close, prices, inventory, labels, local_day, instant
    store=Store(HOME/'market')
    at=instant(at.isoformat())
    with store.read() as db:
        integrity=[r[0] for r in db.execute('PRAGMA integrity_check')]==['ok']
        foreign=db.execute('PRAGMA foreign_key_check').fetchone() is None
        duplicates=db.execute('''SELECT 1 FROM db1_bars GROUP BY symbol,interval,end,available
                                 HAVING count(*)>1 LIMIT 1''').fetchone() is not None
    copies=sorted((HOME/'backups').glob('????????-??????'))
    current=copies[-1] if copies else None
    verified=verified_backup(current)
    result=dict(integrity=integrity,foreignKeys=foreign,uniqueRevisions=not duplicates,
                backup=current.name if current else None,checksumVerified=verified,
                calendarThrough=store.cal.last,calendarCovers=store.cal.covers(local_day(at)),
                decisionEligible=False,symbols={})
    passed=integrity and foreign and not duplicates and verified and result['calendarCovers']
    due=daily_due(store,at)
    if not due:
        raise ValueError('NO_CLOSED_DAY')
    for ticker in active():
        data=read(HOME/ticker/'prices.json')
        daily=prices(store,ticker,'1d',at)
        dates={local_day(row['end']) for row in daily}
        have=inventory(store,ticker,at)
        previous=due[-1]
        absent=sorted(set(labels(previous,at))-have.get(previous.date,set()))
        missing=[s.date for s in due[-121:] if s.date not in dates]
        close=latest_close(store,ticker,at)
        total=sum(map(len,have.values()))
        matches=(data.get('symbol')==ticker and data.get('decisionEligible') is False
                 and data.get('calendarThrough')==store.cal.last
                 and data.get('daily',{}).get('count')==len(dates)
                 and data.get('daily',{}).get('through')==previous.date
                 and data.get('daily',{}).get('close')==close.get('dailyClose')
                 and data.get('daily',{}).get('regularClose')==close.get('regularClose')
                 and data.get('minute',{}).get('count')==total
                 and data.get('lastAttempt',{}).get('status')=='OK')
        result['symbols'][ticker]=dict(lastDue=previous.date,daily=len(dates),minute=total,
                minuteDays=len(have),dailyGaps=missing,previousMinuteGaps=absent,
                publishedMatches=matches,close=close)
        passed=passed and matches and not absent and not missing
    result['storage']='OK' if passed else 'CHECK'
    return result


def selected_report(home, ticker, day, at):
    from tools.selected_paper import folder, selection
    try:
        choice=selection(home,ticker)
        key=choice['policy']
        base=folder(home,ticker)
        attempt=read(base/'scheduled.json')
        latest=read(base/(key+'.json'))
        if not all(d.get('mode')=='PAPER_ONLY' and d.get('decisionEligible') is False
                   and d.get('ticker')==ticker and d.get('policy')==key and d.get('date')==day
                   and d.get('revision')==choice['revision']
                   and d.get('status') in ('PREOPEN','INTRADAY','MARKED') for d in (latest,attempt)):
            return None
        if day in latest.get('missingDecisions',[]):
            return None
        stamp=datetime.fromisoformat(attempt['updated'])
        if (attempt.get('automatic') is not True or stamp>datetime.fromisoformat(latest['updated']) or stamp>at or stamp.astimezone(KST).date().isoformat()!=day
                or latest['status']!='MARKED' and (at-stamp).total_seconds()>4200):
            return None
        return latest['status']
    except (OSError,ValueError,TypeError,KeyError):
        return None


def preopen(at):
    day=at.date().isoformat()
    src=locate(HOME/'market/mi.sqlite3')
    with closing(sqlite3.connect(src.as_uri()+'?mode=ro',uri=True)) as db:
        cfg=json.loads(db.execute('SELECT calendar FROM db1_config').fetchone()[0])
        ok=db.execute('pragma quick_check').fetchone()==('ok',)
    sessions=[s['date'] for s in cfg['sessions']]
    if day not in sessions:
        coverage=cfg.get('coverage',{})
        return dict(date=day,status='CLOSED' if coverage.get('from',sessions[0])<=day<=coverage.get('to',sessions[-1])
                    else 'CALENDAR_UNKNOWN')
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
    def timestamp(value):
        try:
            t=datetime.fromisoformat(value)
            if t.tzinfo:
                return t.astimezone(KST)
        except (ValueError,TypeError):
            pass
        return datetime.min.replace(tzinfo=KST)
    checks={
        'integrity':ok,
        'daily':prices.get('daily',{}).get('through')==prev and prices['daily'].get('sma121') is not None,
        'regular_close':prices.get('daily',{}).get('closeVerified') is True,
        'minute':prices.get('minute',{}).get('through')==prev and not unasked('010060',prev,prices['minute']),
        'fresh':prices.get('symbol')=='010060' and prices.get('status') in ('READY','PARTIAL')
                and prices.get('lastAttempt',{}).get('status')=='OK'
                and at.replace(hour=7,minute=30,second=0,microsecond=0)<=timestamp(prices.get('as_of'))<=at,
        'patterns':all(prices.get('patterns',{}).get(i,{}).get('status') in ('matched','no_match')
                       for i in ('1d','1w')),
        'collect':step('collect').get('status')=='COLLECTED',
        'verified':v.get('status')=='VERIFIED' and bool(v.get('records')) and v['records']==plan.get('records'),
        'paper':step('decision').get('status') in ('PAPER_READY','ALREADY_SAVED') and plan.get('mode')=='PAPER_ONLY'
            and plan.get('decisionEligible') is False and plan.get('date')==day
            and at.replace(hour=8,minute=40,second=0,microsecond=0)<=timestamp(plan.get('completed'))<
            at.replace(hour=8,minute=50,second=0,microsecond=0),
        'inventory':all(k in inv and inv[k]>=0 and inv[k]==plan.get('seed',{}).get(k) for k in ('cash','shares')),
        'r3':r.get('policy')=='OCI-20261219-R3' and r.get('mode')=='PAPER_ONLY' and r.get('decisionEligible') is False
            and r.get('date')==day and r.get('status')=='PREOPEN',
    }
    selected=(HOME/'010060/forward/selection.json').exists()
    if selected:
        del checks['r3']
        checks['selected']=selected_report(HOME,'010060',day,at)=='PREOPEN'
    return dict(date=day,previous=prev,status='PAPER_CHECKED' if all(checks.values()) else 'HOLD',
                checks=checks,decisionEligible=False,
                automaticPolicy=read(HOME/'010060/forward/selection.json').get('policy') if selected else 'Point B',
                comparison=None if selected else 'R3')


DASHBOARDS = {'local':'127.0.0.1', 'private':'10.255.255.253'}
VIEWS = ('live-status','market-intelligence','paper-policy','agentic-decision','live-policy')


ASSETS = {'/':('text/html',b'id="watch-state"'),
          '/gui/app.mjs':('text/javascript',b'/api/gui/v1/watchlist'),
          '/gui/watch-view.mjs':('text/javascript',b'export function renderStatus'),
          '/gui/oci-view.mjs':('text/javascript',b'export function renderDecision'),
          '/gui/research-view.mjs':('text/javascript',b'export function renderResearch'),
          '/gui/lab-view.mjs':('text/javascript',b'export function renderLab'),
          '/gui/symbol-view.mjs':('text/javascript',b'export function renderSymbol'),
          '/gui/chart.mjs':('text/javascript',b'export function plot')}


def dashboard_get(host,path):
    # Direct requests to the two operator endpoints. Never forward redirects or credentials.
    with closing(http.client.HTTPConnection(host,8283,timeout=8)) as conn:
        media,marker=ASSETS.get(path,('application/json',None))
        conn.request('GET',path if marker else '/api/gui/v1/'+path,headers={'Cache-Control':'no-store'})
        r=conn.getresponse()
        if r.status!=200 or r.headers.get_content_type()!=media:
            raise ValueError('HTTP_'+str(r.status))
        body=r.read(2_000_000)
        if marker:
            if marker not in body:
                raise ValueError('ASSET')
            return
        return json.loads(body)


def verify_projection(folder,view,watch):
    if view in ('live-status','market-intelligence'):
        prices=read(folder/'prices.json')
        p=watch['prices']
        if not p['asOf'] or p['asOf']!=prices['as_of'] or p['status']=='ERROR':
            return False
        for key,interval in [('daily','1d'),('minute','1m')]:
            source=prices[key]
            if p[key]['count']!=source['count'] or p[key]['through']!=source['through']:
                return False
            bars=watch['charts'][interval]
            if source['count'] and (not bars or bars[0]['day']!=source['through']):
                return False
            if key=='daily' and len(bars)!=min(121,source['count']):
                return False
        for interval in ('1m','5m','1d','1w'):
            expected=prices['patterns'][interval]
            if not expected['status'] or p['patterns'][interval]['status']!=expected['status']:
                return False
        if view=='market-intelligence' and (folder/'company.json').exists():
            c=read(folder/'company.json')
            if watch['company']['received']!=c['collected_at'] or not watch['company']['sections']:
                return False
    elif view in ('paper-policy','agentic-decision'):
        if view=='paper-policy':
            daily=read(folder/'daily-replay.json')
            prices=read(folder/'prices.json')
            if watch['dailyStatus']!='COMPLETE' or daily['status']!='COMPLETE' or not (
                    daily['as_of']==watch['asOf'] and (watch['asOf']==prices['as_of'] or
                    watch.get('dailyFrozen') and (folder/'forward/selection.json').exists() and watch['asOf']<prices['as_of'])):
                return False
            runs={r['id']:r for r in watch['runs']}
            run=runs['daily']
            if (len(run['prices'])!=daily['days']-30 or run['count']!=len(daily['trades']) or
                    len(run['fills'])!=2*run['count']+int(bool(daily['position'])) or
                    run['prices'][-1]['date']!=(daily['end'] if watch.get('dailyFrozen') else prices['daily']['through'])):
                return False
            for result in runs.values():
                if (not result['curve'] or [r['date'] for r in result['prices']]!=[r['date'] for r in result['curve']]
                        or result['curve'][-1]['net']!=result['net']):
                    return False
            diag=read(folder/'diagnostic.json')
            if watch['diagnostic']['status']!=diag['status'] or watch['diagnostic']['dates']!=diag['dates']:
                return False
        if (folder/'simulation.json').exists():
            replay=read(folder/'simulation.json')
            s=watch['simulation']
            if (s['status'],s['completed'])!=(replay['status'],replay['completed']):
                return False
            if s['status']=='COMPLETE':
                if view=='agentic-decision':
                    return len(s['plans'])==replay['expected']
                return all(s[b][k]['net']==replay[b][k]['net'] and
                           abs(runs[b+'-'+k]['net']-replay[b][k]['net'])<1e-6
                           for b in ('normal','stress') for k in ('fixed','candidate'))
    return True


def verify_render(ticker):
    result=subprocess.run(['node',str(Path(__file__).with_name('verify_watch_render.cjs')),ticker],
                          timeout=30,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
    return result.returncode==0


def verify_dashboard(ticker):
    name=active().get(ticker)
    if not name:
        raise ValueError('UNKNOWN_SYMBOL')
    checks={}
    summary=None
    verified_runs=None
    for label,host in DASHBOARDS.items():
        step='watchlist'
        try:
            if dashboard_get(host,step)['items'].count({'ticker':ticker,'name':name})!=1:
                raise ValueError('REGISTRY')
            for step in ASSETS:
                dashboard_get(host,step)
            step='symbol-chart'
            data=dashboard_get(host,step+'?ticker='+ticker)
            if (data['ticker'],data['name'])!=(ticker,name):
                raise ValueError('IDENTITY')
            # The chart may already hold a later day than the watchlist summary, never an earlier one.
            if ticker!='010060' and data['daily']['rows'][-1][0]<read(HOME/ticker/'prices.json')['daily']['through']:
                raise ValueError('PROJECTION')
            step='policy-lab'
            data=dashboard_get(host,step+'?ticker='+ticker)
            if (data['ticker'],data['name'])!=(ticker,name) or data['state'] not in ('ok','missing'):
                raise ValueError('IDENTITY')
            for step in VIEWS:
                data=dashboard_get(host,'snapshot?view='+step+'&ticker='+ticker)
                if (data['ticker'],data['view'])!=(ticker,step):
                    raise ValueError('IDENTITY')
                if ticker!='010060':
                    w=data['watch']
                    if (w['ticker'],w['name'])!=(ticker,name) or w['decisionEligible'] is not False:
                        raise ValueError('IDENTITY')
                    if step=='paper-policy' and w.get('dailyStatus') in ('GAP','INSUFFICIENT'):
                        checks[label]=w['dailyStatus']
                        break
                    if not verify_projection(HOME/ticker,step,w):
                        raise ValueError('PROJECTION')
                    if step=='paper-policy':
                        if verified_runs is not None and verified_runs!=w['runs']:
                            raise ValueError('DIFFERENT_PUBLICATIONS')
                        verified_runs=w['runs']
                        run=next(r for r in verified_runs if r['id']=='daily')
                        summary={k:run[k] for k in ('observed','count','wins','losses','avgWin','avgLoss','payoff',
                                                     'winRate','held','net','drawdown')}
                        summary.update(start=run['prices'][0]['date'],end=run['prices'][-1]['date'])
            else:
                checks[label]='OK'
        except (OSError,http.client.HTTPException,ValueError,KeyError,IndexError,TypeError,AttributeError):
            checks[label]=step
    ok=all(v=='OK' for v in checks.values())
    if ok and ticker!='010060':
        try:
            ok=verify_render(ticker)
        except (OSError,subprocess.TimeoutExpired):
            ok=False
        checks['render']='OK' if ok else 'CHARTS'
    status='VISIBLE' if ok else 'DASHBOARD_PENDING'
    if all(v in ('GAP','INSUFFICIENT') for v in checks.values()):
        status='PAPER_PENDING'
    print(json.dumps(dict(ticker=ticker,status=status,checks=checks,daily=summary if ok else None,
                          decisionEligible=False,url='http://10.255.255.253:8283/#/symbol/'+ticker+'/paper')))
    return int(not ok)


def main():
    os.umask(0o077)
    parser=argparse.ArgumentParser()
    sub=parser.add_subparsers(dest='cmd',required=True)
    a=sub.add_parser('add')
    a.add_argument('ticker')
    a.add_argument('name')
    for action in ('leave','return','replay'):
        sub.add_parser(action).add_argument('ticker')
    sub.add_parser('verify').add_argument('ticker')
    sub.add_parser('diagnose').add_argument('ticker')
    for action in ['sync','repair','backup','status','audit','preopen']:
        sub.add_parser(action)
    args=parser.parse_args()
    if args.cmd=='verify':
        return verify_dashboard(args.ticker)
    if args.cmd=='audit':
        report=audit(datetime.now(KST))
        print(json.dumps(report))
        return int(report['storage']!='OK')
    if args.cmd=='status':
        print(json.dumps(status(),ensure_ascii=False))
        return
    HOME.mkdir(parents=True,exist_ok=True,mode=0o700)
    if HOME.is_symlink() or HOME.stat().st_uid!=os.getuid() or HOME.stat().st_mode&0o077:
        raise ValueError('PRIVATE_ROOT_REQUIRED')
    if args.cmd=='add':
        add(args.ticker,args.name)
        return verify_dashboard(args.ticker)
    elif args.cmd in ('leave','return'):
        leave(args.ticker,args.cmd=='return')
    elif args.cmd=='replay':
        from tools.watch_prices import Store
        from tools.watch_paper import publish
        if args.ticker not in active() or args.ticker=='010060':
            raise ValueError('WATCH_SYMBOL_REQUIRED')
        folder=HOME/args.ticker
        with (HOME/'watch-prices.lock').open('a') as lock:
            fcntl.flock(lock,fcntl.LOCK_EX)
            publish(Store(HOME/'market'), folder, args.ticker, read(folder/'prices.json'))
            diagnose(args.ticker)
        return verify_dashboard(args.ticker)
    elif args.cmd=='diagnose':
        if args.ticker not in active():
            raise ValueError('UNKNOWN_SYMBOL')
        diagnose(args.ticker)
    elif args.cmd=='backup':
        with (HOME/'registry.lock').open('a') as reg, (HOME/'watch-prices.lock').open('a') as prices:
            for lock in (reg,prices):
                fcntl.flock(lock,fcntl.LOCK_EX)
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
