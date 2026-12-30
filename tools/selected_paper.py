"""One scheduled paper policy per symbol. No order or account interfaces."""
import argparse
from contextlib import contextmanager
from datetime import datetime
import fcntl
import math
import os
import subprocess
from types import SimpleNamespace

from mi_service.dbv1 import market
from mi_service.dbv1.core import Store
from mi_service.locate import gone, symbols
from mi_service.store import KST, decode, digest, encode, instant, local_day, require
from tools.decision_model import checked, selection as decision_model
from tools.local_luna import POLICY, decide, sha
from tools.oci_r4 import FIRST
from tools.pointb_blind import packet
from tools.pointb_local import NODE, STATE, save
from tools.swing_events import no_buy_days
from tools.pointb_patterns import assess, minute
from tools.pointb_quotes import OCI_INPUTS, morning
from tools.watch_prices import HOME, labels, local_time

OCI = '010060'
SYMBOLS = (OCI, '005850', '005930')
SAMSUNG = '005930'
POLICIES = ('r4','r3','base','trial','drop','pattern','rebound','flow')
OPINION = ('r4','r3','trial','s1')
S1_FIRST = '2026-12-22'
R5_FIRST = '2026-12-24'      # the first day with a saved R5 plan
HISTORY_END = '2026-12-18'
# The book that continues the frozen replay. The displayed representative is the saved selection.
REPRESENTATIVES = {OCI:'r4', '005850':'r4', SAMSUNG:'s1'}
# KIS may publish the newest closed minutes of a thin stock after the hourly collection.
LATE_MINUTES = 3
REVISED_MINUTES = 3


def books(home):
    """The paper books that still go on. The book of a stock that left the watchlist stays as it is."""
    away = gone(home/'symbols.json')        # With an unreadable registry locked() stops each book.
    return tuple(code for code in SYMBOLS if code not in away)



def watched(home):
    """The paper books and after them every other stock of the watchlist, for jobs that only store data about each stock."""
    try:
        others = sorted(set(symbols(home/'symbols.json')).difference(SYMBOLS))
    except (OSError, ValueError, KeyError, TypeError, AttributeError):
        others = []
    return *books(home), *others


def policies(ticker):
    return POLICIES + {SAMSUNG:('s1',), OCI:('r5',)}.get(ticker,())


def read(path):
    require(not path.is_symlink() and path.stat().st_size < 8000000)
    return decode(path.read_bytes())


def folder(home, ticker):
    require(ticker in SYMBOLS and not (home/ticker).is_symlink())
    path = home/ticker/'forward'
    require(not path.is_symlink())
    return path


def selection(home,ticker):
    path = folder(home,ticker)/'selection.json'
    item = read(path)
    require(item['ticker']==ticker and item['policy'] in policies(ticker) and item['mode']=='PAPER_ONLY'
            and item['decisionEligible'] is False and type(item['revision']) is int and item['revision']>0)
    return item


@contextmanager
def locked(home,ticker):
    path = folder(home,ticker)
    require(ticker in symbols(home/'symbols.json'))
    path.mkdir(mode=0o700,exist_ok=True)
    with (path/'run.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield path


def choose(home,ticker,policy,revision):
    require(policy in policies(ticker))
    with locked(home,ticker) as path:
        dest = path/'selection.json'
        current = selection(home,ticker)['revision'] if dest.exists() else 0
        require(current==revision)
        record = dict(ticker=ticker,policy=policy,revision=current+1,mode='PAPER_ONLY',
                      decisionEligible=False,updated=datetime.now(KST).isoformat())
        save(dest,record)
        return record


def window(store,at):
    day = at.date().isoformat()
    coverage = store.config['coverage']
    require(coverage['from']<=day<=coverage['to'] and store.config['watch_prices']==1)
    return [s for s in store.cal.sessions if s.date<=day]


def history(store,ticker,sessions,cutoff):
    # Receipt revisions must be visible at the supplied cutoff. Never use an after-hours close.
    dates = {s.date:s for s in sessions[-62:]}
    with store.read() as db:
        rows = market.prices(db,ticker,'1m',cutoff,'receipt',since=next(iter(dates.values())).open_at,watch=True)
    data = {}
    for row in rows:
        dt = local_time(row['start'])
        day = dt.date().isoformat()
        if day not in dates:
            continue
        require(row['basis']=='unadjusted' and row['simultaneous']==1 and row['raw_origin']=='receipt'
                and row['seen']<=cutoff and row['written']<=cutoff and row['available']<=cutoff
                and row['end']<=cutoff and local_time(row['end']).timestamp()-dt.timestamp()==60
                and dt.second==dt.microsecond==0)
        v = decode(row['ohlcv'])
        o,h,l,c,vol = [float(v[k]) for k in ('open','high','low','close','volume')]
        require(all(math.isfinite(x) for x in (o,h,l,c,vol)) and vol>=0 and
                0<l<=min(o,c)<=max(o,c)<=h)
        data.setdefault(day,[]).append([dt.strftime('%H%M%S'),o,h,l,c,vol])
    return data


def collected(home,ticker,day):
    """The last completed collection of an incomplete day: [asked on, last minute asked, digest of absent minutes]."""
    path = home/ticker/'minute-attempts.json'
    return read(path).get(day) if path.exists() else None


def validate_span(raw,expected,attempt=None):
    """Count unreceived minutes. The newest may be absent only with proof of a completed collection."""
    times = [b[0] for b in raw]
    require(times==sorted(set(times)) and set(times)<=set(expected))
    require(not expected or times and times[0]==expected[0])
    if expected and times[-1]!=expected[-1]:
        absent = sorted(set(expected)-set(times))
        require(attempt and attempt[1:]==[expected[-1],digest(absent)]
                and len(expected)-1-expected.index(times[-1])<=LATE_MINUTES)
    return len(expected)-len(times)


def prior_input(store,ticker,sessions,cutoff):
    require(len(sessions)>=20)
    days = sessions[-20:]
    data = history(store,ticker,days,cutoff)
    daily = []
    for s in days:
        rows = data[s.date]
        validate_span(rows,labels(s,cutoff))
        liquid = [b for b in rows if b[5]>0]
        require(liquid)
        daily.append([liquid[0][1],max(b[2] for b in liquid),min(b[3] for b in liquid),
                      liquid[-1][4],sum(b[5] for b in liquid)])
    return packet(daily),data[days[-1].date][-1][4]


def preopen_input(home,ticker,at,store,sessions):
    day = at.date().isoformat()
    prices = read(home/ticker/'prices.json')
    require(prices['symbol']==ticker and prices['lastAttempt']['status']=='OK'
            and prices['decisionEligible'] is False and prices['daily']['closeVerified'] is True
            and prices['daily']['through']==sessions[-2].date
            and local_day(prices['as_of'])==day and instant(prices['as_of'])<=instant(at.isoformat()))
    require(instant(prices['as_of'])>=instant(day+'T07:30:00+09:00'))
    evidence,prior = prior_input(store,ticker,sessions[:-1],instant(prices['as_of']))
    return evidence,prior,instant(prices['as_of'])


def prepare(home,ticker,at,store,*,clock=lambda:datetime.now(KST),infer=decide):
    """Primary price-only preopen request. Never retry a claimed turn."""
    require(ticker in SYMBOLS[1:])
    day = at.date().isoformat()
    sessions = window(store,at)
    if sessions[-1].date!=day:
        return 'CLOSED'
    require('07:30'<=at.strftime('%H:%M')<'08:50')
    with locked(home,ticker) as dest:
        selection(home,ticker)
        base = dest/'morning'/day
        if base.exists():
            return 'ALREADY_SAVED' if (base/'plan.json').is_file() else 'INCOMPLETE'
        if os.path.lexists(dest/'supplements'/day):
            return 'ALREADY_SAVED' if (dest/'supplements'/day/'plan.json').is_file() else 'INCOMPLETE'
        evidence,prior,_ = preopen_input(home,ticker,at,store,sessions)
        deadline = at.replace(hour=8,minute=50,second=0,microsecond=0)
        remaining = int((deadline-clock()).total_seconds())-10
        require(remaining>0)
        # decide creates the directory exclusively before invoking the model.
        profile = decision_model(home,ticker)
        answer = infer(base,evidence,model=profile['model'],effort=profile['effort'],
                       web=False,timeout=min(450,remaining))
        req,reply = read(base/'request.json'),read(base/'answer.json')
        end = clock()
        require(at<=end<deadline and reply['answer']==answer
                and all(req[k]==reply[k]==profile[k] for k in ('model','effort'))
                and reply['web'] is False and reply['web_searches']==0 and answer['links']==[]
                and answer['evidence_ids']==['PRICE'] and req['prompt'].startswith(POLICY+'\n')
                and req['prompt'].endswith('\n'+encode(evidence))
                and sha(req['prompt'])==req['input_sha256']==reply['input_sha256']
                and instant(at.isoformat())<=instant(reply['start'])<=instant(reply['end'])<=instant(end.isoformat()))
        save(base/'plan.json',dict(mode='PAPER_ONLY',decisionEligible=False,date=day,ticker=ticker,
             priorClose=prior,ids=['PRICE'],answer=answer,completed=end.isoformat(),source=digest(reply),
             decisionModel=profile))
        return 'PAPER_READY'


def opinion(home,ticker,day,at):
    if ticker==OCI:
        if not (STATE/'sessions'/day/'plan.json').exists():
            return None
        item = morning(STATE,day)
        require(item['ids'] in OCI_INPUTS)
    else:
        directory = folder(home,ticker)/'morning'/day
        if not (directory/'plan.json').exists():
            return None
        item = read(directory/'plan.json')
        reply = read(directory/'answer.json')
        require(item['ticker']==ticker and item['ids']==['PRICE'] and item['source']==digest(reply)
                and reply['answer']==item['answer'] and item['date']==day)
    require(item['mode']=='PAPER_ONLY' and item['decisionEligible'] is False and item['priorClose']>0
            and local_day(item['completed'])==day and instant(item['completed'])<=instant(at.isoformat())
            and instant(item['completed'])<instant(day+'T08:50:00+09:00'))
    return item


def r5_decision(home,ticker,day,at):
    """What the live program could use that day, frozen once. None is a day without a plan and never buys."""
    path = folder(home,ticker)/'days'/(day+'.json')
    if path.exists():
        saved = read(path)
        require(saved['ticker']==ticker and saved['date']==day and saved['digest']==digest(saved['decision']))
        return saved['decision']
    from tools import swing_live_r5     # it reads this module
    ready = datetime.fromisoformat(day+swing_live_r5.READY)
    if at < ready:
        raise ValueError('MISSING_DECISION')    # the last word on today's buys is not in yet
    try:
        row = swing_live_r5.decision(SimpleNamespace(ticker=ticker),ready,None)
    except (ValueError,KeyError,TypeError):
        row = None      # the live program does not buy on a damaged plan either
    if row and day in no_buy_days(ticker):
        row = dict(row,allow=False)     # the live program holds new buys on these days as well
    save(path,dict(ticker=ticker,date=day,mode='PAPER_ONLY',decisionEligible=False,decision=row,digest=digest(row)))
    return row


def recorded_model(home, ticker, day, source):
    # Older paper records may not identify the model. Never substitute today's preference.
    if not source or 'decisionModel' not in source:
        return None
    base = STATE/'sessions'/day if ticker == OCI else folder(home,ticker)/'morning'/day
    try:
        profile = checked(source['decisionModel'])
        req, reply = read(base/'request.json'), read(base/'answer.json')
        require(not base.is_symlink() and source['date'] == day and source['answer'] == reply['answer'])
        require(all(req[k] == reply[k] == profile[k] for k in ('model','effort')))
        require(sha(req['prompt']) == req['input_sha256'] == reply['input_sha256'])
        require(instant(day+'T07:30:00+09:00') <= instant(reply['start']) <= instant(reply['end'])
                <= instant(source['completed']) < instant(day+'T08:50:00+09:00'))
        return profile
    except (OSError, KeyError, ValueError, AttributeError, TypeError):
        return None


def keep_saved(raw,saved):
    """KIS can return either of two values for one settled minute. The first saved bar stays; a wide change still fails."""
    first = {b['minute']:[b[k] for k in ('open','high','low','close','volume')] for b in saved}
    revised = [minute(b[0]) for b in raw if b[1:]!=first.get(minute(b[0]),b[1:])]
    require(len(revised)<=REVISED_MINUTES)
    return [[b[0],*first[minute(b[0])]] if minute(b[0]) in revised else b for b in raw],revised


def observed(store,ticker,sessions,cutoff,attempt=None,saved=()):
    current = sessions[-1]
    day = current.date
    data = history(store,ticker,sessions,cutoff)
    prev = sessions[-2]
    previous = [(s.date,data[s.date]) for s in sessions[-62:-1] if s.date in data]
    require(previous and previous[-1][0]==prev.date and previous[-1][1][-1][0]==labels(prev,cutoff)[-1])
    raw,revised = keep_saved(data.get(day,[]),saved)
    expected = labels(current,cutoff)
    start = minute(current.open.replace(':',''))
    end = minute(current.close.replace(':',''))-10
    # A finished session still needs its final minute. The replay engine cannot close a day without it.
    gaps = validate_span(raw,expected,attempt if start+len(expected)<end else None)
    # An hour is graded once its deciding minute is settled. A late bar must not change a saved grade.
    settled = minute(raw[-1][0])+1 if raw else start
    bars = [dict(minute=minute(t),open=o,high=h,low=l,close=c,volume=v) for t,o,h,l,c,v in raw]
    signals = [assess(previous,day,raw,t) for t in range(start+60,min(end,settled+1),60)]
    return dict(date=day,priorCompleteClose=previous[-1][1][-1][4],sessionStartMinute=start,
                continuousLast=end-1,bars=bars,signals=signals,gaps=gaps),revised


def finished(store,ticker,session,cutoff):
    """Whether the prices received until `cutoff` hold the first and the last minute of a past session."""
    rows,expected = history(store,ticker,[session],cutoff).get(session.date),labels(session,cutoff)
    return bool(rows) and [rows[0][0],rows[-1][0]]==[expected[0],expected[-1]]


def compute(policy,rows,ticker):
    result = subprocess.run([NODE,'--no-warnings','tools/selected_paper.mjs'],
        input=encode(dict(policy=policy,rows=rows,ticker=ticker)).encode(),capture_output=True,check=True,timeout=90,
        env={'PATH':os.defpath})
    return decode(result.stdout)


def origin(home, ticker, policy, book):
    """The frozen comparison is part of the watch backup, independent of the research directory."""
    path = folder(home,ticker)/(policy+'-origin.json')
    if not book or 'historyDigest' not in book:
        # A lost linked book must not silently restart from the default capital.
        require(not os.path.lexists(path))
        return None
    require(policy==REPRESENTATIVES[ticker] and book['historyThrough']==HISTORY_END)
    data = read(path)
    require(digest(data)==book['historyDigest'] and data['ticker']==ticker and data['policy']==policy)
    require(data['linkedAt']==book['linkedAt'] and instant(data['linkedAt'])<=instant(book['updated']))
    return data


def capture_origin(home,ticker,policy,at,previous):
    require(policy==REPRESENTATIVES[ticker] and previous['status']=='MARKED')
    require(previous['policy']==policy and previous['ticker']==ticker and previous['mode']=='PAPER_ONLY'
            and previous['decisionEligible'] is False and previous['startedOn']>=FIRST
            and previous['date']<=at.date().isoformat() and instant(previous['updated'])<=instant(at.isoformat()))
    packet = subprocess.run([NODE,'--no-warnings','tools/paper_history.mjs',ticker],
        capture_output=True,check=True,timeout=90,
        env={'PATH':os.defpath,'PRISM_PAPER_HISTORY_ROOT':str(home.parent)})
    data = decode(packet.stdout)
    require(set(data)=={'rows','decisionModel'} and len(data['rows'])==(111 if ticker==SAMSUNG else 66))
    checked(data['decisionModel'])
    return dict(data,ticker=ticker,policy=policy,beforeLink=previous,linkedAt=at.isoformat())


def link(home,ticker,at,store=None,*,include_reconstructed=False):
    """One-time, explicit migration. Publish only a completely replayed ledger under the writer lock."""
    with locked(home,ticker) as dest:
        selected = selection(home,ticker)
        policy = selected['policy']
        path = dest/(policy+'.json')
        previous = read(path)
        require(previous['revision']==selected['revision'] and policy==REPRESENTATIVES[ticker])
        frozen = dest/(policy+'-origin.json')
        if 'historyDigest' in previous:
            origin(home,ticker,policy,previous)
            return dict(ticker=ticker,policy=policy,status='ALREADY_LINKED')
        store = store or Store(home/'market')
        data = capture_origin(home,ticker,policy,at,previous)
        if include_reconstructed:
            from tools.paper_supplement import load
            require(previous['startedOn']>FIRST and opinion(home,ticker,FIRST,at) is None)
            item=load(home,ticker,FIRST,at)
            require(item and item['kind']=='RECONSTRUCTED' and item['through']==HISTORY_END)
            sessions=[s for s in window(store,at) if s.date<FIRST]
            evidence,prior=prior_input(store,ticker,sessions,instant(item['asOf']))
            require(evidence==item['packet'] and prior==item['priorClose'])
            data['reconstruction']=digest(item)
        if os.path.lexists(frozen):
            # A crash between the two atomic saves may leave the verified origin alone.
            saved = read(frozen)
            require(dict(saved,linkedAt=data['linkedAt'])==data)
            data = saved
        result = replay(home,ticker,policy,at,store,None,data)
        # Every original session must retain the exact same decision inputs.
        dates = [d['date'] for d in result['days']]
        offset = dates.index(previous['startedOn'])
        end = dates.index(previous['date'])+1
        require(result['sources'][offset:end]==previous['sources'] and result['asOf']>=previous['asOf'])
        require(result['status']=='MARKED' and result['date']>=previous['date'])
        if not frozen.exists():
            save(frozen,data)
        require(digest(read(frozen))==result['historyDigest'])
        require(previous==read(path) and selected==selection(home,ticker))
        save(path,dict(result,automatic=False,revision=selected['revision']))
        # This migration was not a scheduled execution.
        meta={k:result[k] for k in ('mode','decisionEligible','ticker','policy','date','updated','asOf','status')}
        save(dest/(policy+'-status.json'),dict(meta,automatic=False,revision=selected['revision']))
        return dict(ticker=ticker,policy=policy,status='LINKED',start=dates[0],date=dates[-1],days=len(dates))


def without_rest_days(book,sessions):
    """The saved book without last days that the corrected calendar has as closed. They are in it only as before the open."""
    known = {s.date for s in sessions}
    while book and len(book.get('days',())) > 1 and book['date'] not in known and book['days'][-1]['status']=='PREOPEN':
        book = dict(book,days=book['days'][:-1],sources=book['sources'][:-1],date=book['days'][-2]['date'])
    return book


def replay(home,ticker,policy,at,store,previous,initial=None):
    sessions = window(store,at)
    previous = without_rest_days(previous,sessions)
    today = at.date().isoformat()
    if initial is not None:
        # Link the last marked session before the next open. Never invent a
        # preopen turn or change the clock used by scheduled/manual updates.
        if sessions and sessions[-1].open_at>instant(at.isoformat()):
            sessions=sessions[:-1]
        require(sessions and initial['beforeLink']['date']==sessions[-1].date)
    target = sessions[-1].date
    require(target>=FIRST and ticker in store.config['symbols'])
    publication = read(home/ticker/'prices.json')
    require(publication['symbol']==ticker and publication['lastAttempt']['status']=='OK'
            and publication['decisionEligible'] is False and publication['status'] in ('READY','PARTIAL'))
    cutoff = instant(publication['as_of'])
    if target==today:
        require(cutoff>=instant(today+'T07:30:00+09:00'))
    require(cutoff<=instant(at.isoformat()) and local_day(cutoff)>=target)
    if initial is not None:
        saved_cutoff=instant(initial['beforeLink']['asOf'])
        require(local_day(saved_cutoff)==target and saved_cutoff<=cutoff)
        cutoff=saved_cutoff
    dest = folder(home,ticker)
    first = {'s1':S1_FIRST,'r5':R5_FIRST}.get(policy,FIRST)
    rows,skipped,models = [],[],[]
    seed = initial if initial is not None else origin(home,ticker,policy,previous)
    prior_book = initial['beforeLink'] if initial is not None else previous
    linked = {}
    if seed:
        first = FIRST
        rows = list(seed['rows'])
        calendar = [s.date for s in sessions if s.date < first]
        require(rows and rows[-1]['date']==HISTORY_END and [r['date'] for r in rows]==calendar[-len(rows):])
        models = [checked(seed['decisionModel'])]*len(rows)
        linked = dict(historyThrough=HISTORY_END,historyDigest=digest(seed),linkedAt=seed['linkedAt'])
    for i,session in enumerate(sessions):
        day = session.date
        if day<first:
            continue
        missing = seed is not None and previous is not None and day in previous['missingDecisions']
        source = opinion(home,ticker,day,at) if policy in OPINION and not missing else None
        supplement = None
        if policy==REPRESENTATIVES[ticker] and not missing and source is None:
            from tools.paper_supplement import load
            retrospective = day==FIRST and seed and seed.get('reconstruction')
            item=load(home,ticker,day,at) if day>FIRST or retrospective else None
            if retrospective:
                require(item and item['kind']=='RECONSTRUCTED' and digest(item)==retrospective)
            if item and (item['kind']=='PRICE_ONLY' or retrospective):
                require(item['through']==sessions[i-1].date)
                supplement=source=item
        if seed and source is None:
            require(day < today or at.strftime('%H:%M') >= '08:50')
        elif policy in OPINION and source is None:
            if rows or previous and day>=previous['startedOn']:
                raise ValueError('MISSING_DECISION')
            skipped.append(day)
            continue
        path = dest/'inputs'/(day+'.json')
        frozen = read(path) if path.exists() else None
        if prior_book and not frozen and prior_book['startedOn']<=day<=prior_book['date']:
            raise ValueError('MISSING_INPUT')
        if frozen and frozen['closed']:
            require(frozen['ticker']==ticker and frozen['digest']==digest(frozen['row']) and frozen['asOf']<=cutoff)
            row = frozen['row']
        else:
            asof = min(cutoff,instant(day+'T20:30:00+09:00'))
            # The PC was off that evening. What it received later completes the day, and the record says so.
            late = day<today and asof<cutoff and not finished(store,ticker,session,asof)
            if late:
                asof = cutoff
            row,revised = observed(store,ticker,sessions[:i+1],asof,collected(home,ticker,day) if day==today else None,
                                   frozen['row']['bars'] if frozen else ())
            revised = sorted({*revised,*(frozen or {}).get('revised',())})
            if frozen:
                old = frozen['row']
                require(frozen['ticker']==ticker and frozen['digest']==digest(old) and frozen['asOf']<=asof
                        and row['bars'][:len(old['bars'])]==old['bars']
                        # Method grades are tuples in memory and arrays in the saved JSON.
                        and encode(row['signals'][:len(old['signals'])])==encode(old['signals'])
                        and row['priorCompleteClose']==old['priorCompleteClose'])
            closed = bool(row['bars'] and row['bars'][-1]['minute']==row['continuousLast'])
            require(closed or day==today)
            save(path,dict(ticker=ticker,asOf=asof,closed=closed,row=row,digest=digest(row),
                           **({'revised':revised} if revised else {}),**({'late':True} if late else {})))
        require(row['date']==day)
        if seed:
            require(rows[-1]['bars'][-1]['close']==row['priorCompleteClose'])
            if not source:
                row = dict(row,missingDecision=True)
        if policy=='r5':
            plan = r5_decision(home,ticker,day,at)
            if plan:
                require(plan['priorCompleteClose']==row['priorCompleteClose'])
                row = dict(row,allow=plan['allow'],r5=plan['plan'])
            else:
                row = dict(row,missingDecision=True)
        if source:
            require(source['priorClose']==row['priorCompleteClose'])
            row = dict(row,answer=source['answer'],ids=source['ids'])
        if supplement:
            row=dict(row,decisionStatus=supplement['kind'],supplementDigest=digest(supplement))
            models.append(supplement['decisionModel'])
        else:
            models.append(recorded_model(home,ticker,day,source))
        rows.append(row)
    if not rows:
        raise ValueError('MISSING_DECISION')
    if previous:
        require(previous['mode']=='PAPER_ONLY' and previous['decisionEligible'] is False
                and previous['policy']==policy and previous['ticker']==ticker and previous['asOf']<=cutoff
                and previous['startedOn']==rows[0]['date'] and previous['date']<=target)
        prefix = previous['sources']
        require(prefix==[digest({k:v for k,v in r.items() if k not in ('bars','signals','gaps')}) for r in rows[:len(prefix)]])
    last = rows[-1]
    final = last['bars'][-1]['minute'] if last['bars'] else None
    status = 'MARKED' if final==last['continuousLast'] else 'INTRADAY' if final is not None else 'PREOPEN'
    if target==today and status!='MARKED':
        now_minute = at.hour*60+at.minute
        require(now_minute<=last['continuousLast']+1 and (final is not None or now_minute<last['sessionStartMinute'])
                and (final is None or now_minute-final<=70))
    result = compute(policy,rows,ticker)
    days = result['days']
    require(len(days) == len(rows))
    for day, row, model in zip(days,rows,models):
        require(day['date'] == row['date'])
        day['decisionModel'] = model
        if 'supplementDigest' in row:
            day.update(decisionStatus=row['decisionStatus'],supplementDigest=row['supplementDigest'])
    require(days[-1]['status'] == status and days[-1]['lastMinute'] == final)
    if previous:
        require(previous['fills']==result['fills'][:len(previous['fills'])])
        if seed:
            require('days' in previous and len(previous['days']) >= len(seed['rows'])+1)
        if 'days' in previous:
            saved = previous['days']
            require(len(saved) == len(previous['sources']) and saved[-1]['date'] == previous['date'])
            for old, current in zip(saved, days):
                require(old['date'] == current['date'] and old['decisionModel'] == current['decisionModel'])
                if old['status'] == 'MARKED':
                    # Only pre-link legacy records lack the four per-day account fields.
                    if not seed and 'count' not in old:
                        current = {k:v for k,v in current.items() if k not in ('cash','shares','mark','count')}
                    require(old == current)
    return dict(mode='PAPER_ONLY',decisionEligible=False,ticker=ticker,policy=policy,date=target,
                updated=at.isoformat(),asOf=cutoff,startedOn=rows[0]['date'],missingBeforeStart=skipped,
                status=status,lastMinute=final,gaps=sum(r['gaps'] for r in rows),
                missingHours=sum(s['status']=='MISSING' for r in rows for s in r['signals']),sources=[digest({k:v for k,v in r.items() if k not in ('bars','signals','gaps')}) for r in rows],
                **linked,**result)


def update(home,ticker,at,requested=None,store=None,*,scheduled=None):
    """A scheduled comparison book is automatic too, but only the selected book proves the hourly run."""
    with locked(home,ticker) as dest:
        selected = selection(home,ticker)
        policy = selected['policy'] if requested is None else requested
        require(policy in policies(ticker))
        path = dest/(policy+'.json')
        meta = dict(mode='PAPER_ONLY',decisionEligible=False,ticker=ticker,policy=policy,
                    updated=at.isoformat(),automatic=requested is None or bool(scheduled),revision=selected['revision'])
        try:
            previous = read(path) if path.exists() else None
            store = store or Store(home/'market')
            if meta['automatic'] and window(store,at)[-1].date!=at.date().isoformat():
                return dict(meta,status='CLOSED')
            result = replay(home,ticker,policy,at,store,previous)
            save(path,dict(result,automatic=meta['automatic'],revision=meta['revision']))
            meta.update(status=result['status'],asOf=result['asOf'],date=result['date'])
        except Exception as exc:
            reason = 'NO_PLAN' if str(exc)=='MISSING_DECISION' else 'UNVERIFIED'
            meta.update(status='MISSING',reason=reason)
        save(dest/(policy+'-status.json'),meta)
        if requested is None:
            save(dest/'scheduled.json',meta)
        return meta


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    cmds = parser.add_subparsers(dest='action',required=True)
    for op in ('init','status','run','prepare','select','update','link','cover','reconstruct'):
        sub = cmds.add_parser(op)
        if op in ('select','update','prepare','link','cover','reconstruct'):
            sub.add_argument('ticker',choices=SYMBOLS[1:] if op=='prepare' else SYMBOLS)
        if op in ('select','update'):
            sub.add_argument('policy',choices=POLICIES+('s1','r5'))
        if op=='link':
            sub.add_argument('--include-reconstructed',action='store_true')
        if op=='select':
            sub.add_argument('revision',type=int)
    args = parser.parse_args()
    require(os.environ.get('PRISM_PAPER_EXPECT_ROOT',str(HOME))==str(HOME))
    failed = False
    for ticker in [args.ticker] if hasattr(args,'ticker') else books(HOME):
        try:
            at = datetime.now(KST)
            if args.action=='init' and not (folder(HOME,ticker)/'selection.json').exists():
                record = choose(HOME,ticker,'r4',0)
            elif args.action in ('status','init'):
                record = selection(HOME,ticker)
            elif args.action=='select':
                record = choose(HOME,ticker,args.policy,args.revision)
            elif args.action=='link':
                record = link(HOME,ticker,at,include_reconstructed=args.include_reconstructed)
            elif args.action in ('cover','reconstruct'):
                from tools.paper_supplement import prepare as supplement
                record = dict(ticker=ticker,status=supplement(HOME,ticker,at,Store(HOME/'market'),
                              reconstruct=args.action=='reconstruct'))
            elif args.action=='prepare':
                record = dict(ticker=ticker,status=prepare(HOME,ticker,at,Store(HOME/'market')))
            else:
                record = update(HOME,ticker,at,getattr(args,'policy',None))
                if args.action=='run' and record.get('policy')=='r5':
                    print(encode(record),flush=True)
                    failed |= record.get('status')=='MISSING'
                    record = update(HOME,ticker,at,'r4',scheduled=True)
        except Exception as exc:
            record = dict(ticker=ticker,status='FAILED',error=type(exc).__name__)
        print(encode(record),flush=True)
        failed |= record.get('status') in ('FAILED','MISSING','INCOMPLETE')
    return int(failed)


if __name__=='__main__':
    raise SystemExit(main())
