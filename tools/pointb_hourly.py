"""One evaluation per completed trading hour. Resume only today's verified preopen turn."""
import argparse
from datetime import datetime
import os

from mi_service.store import KST, digest, instant, local_day, now, require
from tools.decision_model import checked
from tools.local_luna import decide, sha
from tools.pointb_local import STATE, prices, reader, save
from tools.pointb_patterns import assess
from tools.pointb_quotes import morning, read, request, schedule, clock


def session(root, day, original):
    directory = root/'sessions'/day
    start = read(directory/'request.json')
    result = read(directory/'answer.json')
    # Pre-selector sessions were pinned to Luna Max. Never resume with a new preference.
    profile = checked(original.get('decisionModel',dict(model='gpt-6-luna',effort='max',revision=0)))
    require(result['answer']==original['answer'] and
            all(start[k]==result[k]==profile[k] for k in ('model','effort')))
    require(local_day(result['start'])==local_day(result['end'])==day)
    require(instant(result['start'])<=instant(result['end'])<=instant(original['completed']))
    require(sha(start['prompt'])==start['input_sha256']==result['input_sha256'])
    require(result['thread'] and (result['web'] is True or (
        result['web'] is False and result.get('paper_morning') is True and start.get('paper_morning') is True
        and (original['inputs']['mode'],original['ids']) in (('PRICE_ONLY',['PRICE']), ('PRICE_INDEX',['PRICE','INDEX_CLOSE']))
        and result['web_searches']==0 and result['answer']['links']==[])))
    return result['thread'], profile


def daily_context(previous):
    # DB1 receipt is daily/weekly only. Never use a stale match as today's signal.
    cutoff = now()
    try:
        result = reader('pattern/search',symbol='010060',origin='receipt',as_of=cutoff,
                        interval='1d',context='1w',format='json')
        require(result['as_of']==cutoff and result['symbol']=='010060' and result['decisionEligible'] is False)
        require(result['status']=='matched' and local_day(result['query']['end'])==previous)
        require(all(m['horizon']['end']<=result['query']['start'] for m in result['matches']))
        return dict(status='matched',day=previous,version=result['version'],
                    distances=[m['distance'] for m in result['matches']],
                    week=result['context']['1w']['status'])
    except (KeyError,TypeError,ValueError,OSError):
        return dict(status='MISSING')


def evaluate(root, at, resume):
    bounds = schedule(at)
    if not bounds:
        return 'CLOSED'
    opening,end = bounds
    current = at.hour*60+at.minute
    slot = current//60*60
    final = end<=current<end+5
    if not final and not (opening+60<=slot<end and current-slot<5):
        return 'OUTSIDE'
    day = at.date().isoformat()
    directory = root/'intraday'/day/clock(end if final else slot)
    try:
        directory.mkdir(parents=True,exist_ok=False,mode=0o700)
    except FileExistsError:
        return 'ALREADY_STARTED'
    path = directory/'status.json'
    report = dict(date=day,start=now(),status='RUNNING')
    save(path,report)
    try:
        original = morning(root,day)
        quote = request('POST')
        require(quote['date']==day and quote['opening']==opening)
        if final:
            report.update(status='MARKED')
        else:
            previous = prices(day)
            require(digest(previous)==original['priceDigest'])
            history = previous['sessions']
            bars = [[clock(b['minute']),b['open'],b['high'],b['low'],b['close'],b['volume']]
                    for b in quote['bars'] if b['minute']<slot]
            signal = assess(history,day,bars,slot)
            report.update(signal=signal,context=daily_context(history[-1][0]),status='CHECKED')
            if signal['status']!='OK':
                report.update(status='MISSING')
            elif resume and not quote['book']['exited']:
                thread,profile = session(root,day,original)
                payload = dict(PRICE=bars[-60:],PATTERN=signal,DAILY=report['context'],
                               book=quote['book'],date=day,asOf=quote['observed'])
                answer = decide(directory/'turn',payload,thread=thread,timeout=360,
                                model=profile['model'],effort=profile['effort'])
                require(set(answer)=={'keep','level','targetFactors','rationale'} and type(answer['keep']) is bool)
                report.update(status='KEPT')
                if not answer['keep']:
                    fresh = request('POST')
                    require(fresh['date']==day and fresh['edits']==quote['edits'] and fresh['book']==quote['book'])
                    patch = {k:v for k,v in answer.items() if k!='keep'}
                    changed = request('PATCH',dict(patch,date=day,version=fresh['version']))
                    report.update(status='AMENDED',version=changed['version'])
    except Exception as exc:
        report.update(status='FAILED',error=type(exc).__name__)
    report['end'] = now()
    save(path,report)
    return report['status']


if __name__=='__main__':
    os.umask(0o077)
    parser = argparse.ArgumentParser()
    parser.add_argument('--resume-today',action='store_true')
    state = evaluate(STATE,datetime.now(KST),parser.parse_args().resume_today)
    print(state)
    raise SystemExit(int(state=='FAILED'))
