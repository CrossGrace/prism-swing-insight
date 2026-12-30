"""Read-only evidence for the Swing status panel. No account or order API."""
from datetime import datetime, timedelta
import json
import re
import subprocess
from xml.etree import ElementTree

from tools import selected_paper as paper
from mi_service.store import KST, instant
from tools.local_luna import sha

ORDER_DAY = '2026-12-22'
ORDER_TIME = ORDER_DAY + 'T08:58:45+09:00'
STARTS = {'010060':'08:40', '005850':'08:00', '005930':'08:12'}
SLOTS = sorted(['08:52','15:46','16:46','20:20'] + [f'{h:02}:12' for h in range(9,17)])
ERRORS = (OSError, ValueError, KeyError, TypeError, AttributeError, IndexError, OverflowError)


def stamp(value):
    return datetime.fromisoformat(instant(value)).astimezone(KST)


def iso(at):
    return at.astimezone(KST).isoformat(timespec='seconds')


def load(path):
    try:
        data = paper.read(path)
        return data if isinstance(data,dict) else {}
    except ERRORS:
        return {}


def task_enabled(raw):
    doc = ElementTree.fromstring(raw.decode('utf-8','replace').split('?>',1)[-1])
    triggers = doc.find('{*}Triggers')
    actions = doc.find('{*}Actions')
    if len(triggers)!=1 or len(actions)!=1:
        return False
    trigger = triggers.find('{*}TimeTrigger')
    action = actions.find('{*}Exec')
    return (doc.find('{*}Settings') is not None and trigger is not None and action is not None
            and doc.findtext('{*}Settings/{*}Enabled','true')=='true'
            and trigger.findtext('{*}Enabled','true')=='true'
            and trigger.find('{*}Repetition') is None
            and stamp(trigger.findtext('{*}StartBoundary'))==stamp(ORDER_TIME)
            and action.findtext('{*}Command','').lower().split(chr(92))[-1]=='wsl.exe'
            and action.findtext('{*}Arguments','').endswith(' start prism-penny-check.service'))


def schedule(at, root):
    day = at.date().isoformat()
    if day>ORDER_DAY:
        return dict(state='EXPIRED', scheduledAt=ORDER_TIME)
    row = dict(state='UNKNOWN', scheduledAt=ORDER_TIME, checkedAt=iso(at))
    try:
        raw = subprocess.check_output(['/mnt/c/Windows/System32/schtasks.exe','/query','/tn',
            'PRISM-WSL-Penny-034830-20261222','/xml'],timeout=3,stderr=subprocess.DEVNULL)
        unit = subprocess.check_output(['systemctl','--user','show','prism-penny-check.service',
            '-p','ExecStart','--value'],timeout=2,stderr=subprocess.DEVNULL,text=True)
        if task_enabled(raw) and re.search(r' -m tools\.swing_penny_check --cash-one-share 2026-12-22 034830\s*;',unit):
            row.update(ticker='034830',quantity=1,state='SCHEDULED' if at<stamp(ORDER_TIME) else 'UNKNOWN')
    except (*ERRORS, subprocess.SubprocessError, ElementTree.ParseError):
        pass
    if day==ORDER_DAY:
        events(row,root/ORDER_DAY/'events.jsonl',at)
    return row


def events(row,path,at):
    """Only expose event category and time. Acceptance does not prove a fill."""
    try:
        if not path.exists():
            if at>=stamp(ORDER_TIME)+timedelta(minutes=5):
                row['state']='REVIEW'
            return
        row['state']='REVIEW'
        if path.is_symlink() or not path.is_file() or path.stat().st_size>65536:
            return
        states = []
        previous = stamp(ORDER_TIME)
        for line in path.read_bytes().splitlines():
            item = json.loads(line)
            t = stamp(item['at'])
            if not previous<=t<=at or t.date().isoformat()!=ORDER_DAY:
                return
            previous=t
            states.append((item['state'],item.get('side')))
            if len(states)==1:
                row['startedAt']=iso(t)
        if not states or states[0][0]!='claimed':
            return
        row['eventAt']=iso(previous)
        last = states[-1][0]
        confirmed = [side for state,side in states if state=='confirmed']
        if last in ('ROUND_TRIP_CONFIRMED','ROUND_TRIP_EARLY_FILL') and confirmed==['02','01']:
            row['state']=last
        elif last=='BUY_UNFILLED' and not confirmed:
            row['state']=last
        elif last in ('SELL_UNFILLED_REVIEW','REVIEW_REQUIRED'):
            row['state']='REVIEW'
        elif last in ('claimed','confirmed','submit_intent','submit_accepted','amend_intent','amend_accepted',
                      'cancel_intent','cancel_accepted') and at < stamp(ORDER_TIME)+timedelta(minutes=5):
            row['state']='RUNNING'
    except ERRORS:
        return


def running():
    try:
        out=subprocess.check_output(['systemctl','--user','list-units','--state=activating,active',
            '--no-legend','--plain','--no-pager','prism-*.service'],text=True,timeout=3,stderr=subprocess.DEVNULL)
        return {line.split()[0] for line in out.splitlines() if line.strip()}
    except (OSError,subprocess.SubprocessError):
        return set()


def plan(home,root,code,day,at,active):
    hm=at.strftime('%H:%M')
    if hm<STARTS[code]:
        return {'state':'WAIT'}
    is_oci=code==paper.OCI
    base=root/'sessions'/day if is_oci else home/code/'forward/morning'/day
    status=load(root/'status'/day/'decision.json') if is_oci else {}
    service='prism-agent-reference-decision.service' if is_oci else f'prism-paper-morning@{code}.service'
    if not (base/'plan.json').is_file():
        if status.get('date')==day and status.get('status')=='FAILED':
            return {'state':'FAILED'}
        if service in active and hm<'08:50':
            return {'state':'RUNNING'}
        return {'state':'INCOMPLETE' if base.exists() else 'UNKNOWN'}
    try:
        p=paper.opinion(home,code,day,at)
        completed=stamp(p['completed'])
        if completed.strftime('%H:%M')<('08:40' if is_oci else '07:30'):
            return {'state':'UNVERIFIED'}
        reply=paper.read(base/'answer.json')
        req=paper.read(base/'request.json')
        if (reply['answer']!=p['answer'] or sha(req['prompt'])!=req['input_sha256']
                or req['input_sha256']!=reply['input_sha256']
                or not stamp(day+('T08:40' if is_oci else 'T07:30')+':00+09:00')<=stamp(reply['start'])<=stamp(reply['end'])<=completed
                or not is_oci and (reply['web'] is not False or reply['web_searches']!=0
                    or reply['answer']['evidence_ids']!=['PRICE'] or reply['answer']['links']!=[])):
            return {'state':'UNVERIFIED'}
        return dict(state='OK',completed=iso(completed))
    except ERRORS:
        return {'state':'UNVERIFIED'}


def ledger(home,code,day,at,slot,active):
    selected=paper.selection(home,code)
    key=selected['policy']
    base=paper.folder(home,code)
    result=dict(policy=key, revision=selected['revision'],state='WAIT' if not slot else 'UNKNOWN')
    if not slot:
        return result
    if 'prism-selected-paper.service' in active:
        result['state']='RUNNING'
    def same(r):
        return all(r.get(k)==selected[k] for k in ('ticker','policy','revision','mode')) and (
            r.get('decisionEligible') is False and r.get('automatic') is True)
    attempt=load(base/'scheduled.json')
    if not same(attempt):
        return result
    when=stamp(attempt['updated'])
    start=stamp(day+'T'+slot+':00+09:00')
    if not start<=when<=min(at,start+timedelta(minutes=4)) or when<stamp(selected['updated']):
        return result
    result['attemptAt']=iso(when)
    if attempt['status']=='MISSING':
        result['state']='NO_PLAN' if attempt.get('reason')=='NO_PLAN' else 'UNVERIFIED'
        return result
    status=load(base/(key+'-status.json'))
    book=load(base/(key+'.json'))
    if (attempt.get('date')==day and attempt['status'] in ('PREOPEN','INTRADAY','MARKED')
            and all(same(r) and all(r.get(k)==attempt[k] for k in ('date','updated','status','asOf'))
                    for r in (status,book))
            and stamp(day+'T07:30:00+09:00')<=stamp(book['asOf'])<=when
            and book['mark']>0 and book['equity']==book['cash']+book['shares']*book['mark']):
        result.update(state=attempt['status'],asOf=iso(stamp(book['asOf'])))
    elif result['state']!='RUNNING':
        result['state']='UNVERIFIED'
    return result


def price(home,code,day,due,at,session,active):
    data=load(home/code/'prices.json')
    daily,minute=data['daily'],data['minute']
    seen=stamp(data['as_of'])
    attempt=stamp(data['lastAttempt']['as_of'])
    if data['symbol']!=code or data['decisionEligible'] is not False or not seen<=attempt<=at:
        return {'state':'UNKNOWN'}
    hm=at.strftime('%H:%M')
    last=minute.get('last')
    row=dict(state='OK',asOf=iso(seen),daily=daily['through'],minuteDay=minute.get('through'),
             last=last,closeVerified=daily.get('closeVerified'),gaps=minute.get('gaps'),
             dayGaps=minute['gapDays'].get(day,0),dueGaps=minute['gapDays'].get(due,0))
    if data['lastAttempt']['status']!='OK':
        row['state']='FAILED'
    elif session and hm>='07:40' and seen<stamp(day+'T07:30:00+09:00'):
        row['state']='STALE'
    elif daily['through']!=due or daily.get('closeVerified') is not True:
        # The close of today is published late. Until 17:00 that alone is a wait, as in swing_health.collect.
        row['state']='WAIT' if daily['through']==due==day and hm<'17:00' else 'CLOSE'
    elif session and hm>=session['open'][:2]+':04':
        end=stamp(day+'T'+session['close']+':00+09:00')
        cycle=min(at,end).replace(minute=4,second=0,microsecond=0)
        if at<cycle:
            cycle-=timedelta(hours=1)
        if (not last or minute['through']!=day or seen<cycle or
                min(at,end)-datetime.strptime(day+last,'%Y-%m-%d%H%M%S').replace(tzinfo=KST)>timedelta(minutes=70)):
            row['state']='RUNNING' if 'prism-watch@sync.service' in active else 'STALE'
    if row['state'] in ('OK','WAIT') and (row['dayGaps'] or row['dueGaps'] or daily.get('gaps')):
        row['state']='PARTIAL'
    return row


def oci(root,home,day,hm):
    details={}
    for name,start in [('collect','08:10'),('verify','08:35'),('decision','08:40')]:
        d=load(root/'status'/day/(name+'.json'))
        details[name]=('WAIT' if hm<start else d.get('status','UNKNOWN') if d.get('date')==day else 'UNKNOWN')
        if name=='verify':
            verify=d
    plan_data=load(root/'sessions'/day/'plan.json')
    final=load(home/'checks'/(day+'.json'))
    details['final']=('WAIT' if hm<'08:55' else final.get('status','UNKNOWN') if final.get('date')==day else 'UNKNOWN')
    if final.get('date')==day and isinstance(final.get('checks'),dict):
        details['failed']=[k for k,v in final['checks'].items() if v is not True]
    if verify.get('date')==day:
        details['today']=verify.get('inputs',{}).get('today')
        if plan_data.get('date')==day:
            details['match']=bool(verify.get('records')) and verify['records']==plan_data.get('records')
            details['fred']='FRED' in plan_data.get('ids',[])
    return details


def observe(home,root,at,previous,session,following,rows,old,manual=False):
    day,hm=at.date().isoformat(),at.strftime('%H:%M')
    active=running()
    opening=session.get('open') if session else None
    closing=session.get('close','15:30') if session else None
    cal=dict(day=day, previous=previous, open=opening, close=closing, next=following)
    slot=max((s for s in SLOTS if s<=hm),default=None)
    phase='CLOSED'
    if session:
        phase='PLAN' if not slot else 'PREOPEN' if slot<opening else 'INTRADAY' if slot<closing else 'MARKED'
    visits=['07:40','08:22','08:39','08:57','09:16','12:16','15:51','17:01','20:31']
    if opening=='09:00':
        visits.insert(1,'08:06')
    if opening=='10:00':
        visits=sorted([v for v in visits if v not in ('08:39','09:16')]+['09:39','10:16'])
    if day==ORDER_DAY:
        visits=sorted(visits+['08:58','09:05'])
    later=next((t for t in visits if session and t>hm),None)
    next_check=day+'T'+later+':00+09:00' if later else following+'T07:40:00+09:00' if following else None
    obs=dict(calendar=cal, phase=phase,slot=slot,nextCheck=next_check,symbols={})
    prior=old.get('observation',{}) if old.get('date')==day else {}
    points={k:dict(v) for k,v in prior.get('checkpoints',{}).items() if isinstance(v,dict)}
    obs['checkpoints']=points
    try:
        obs['oci']=oci(root,home,day,hm)
    except ERRORS:
        obs['oci']={}
    due=day if closing and hm>=(stamp(day+'T'+closing+':00+09:00')+timedelta(minutes=15)).strftime('%H:%M') else previous
    for code in paper.books(home):
        def safe(fn):
            try:
                return fn()
            except ERRORS:
                return {'state':'UNKNOWN'}
        p=safe(lambda: plan(home,root,code,day,at,active)) if session else {'state':'CLOSED'}
        b=safe(lambda: ledger(home,code,day,at,slot,active)) if session else {'state':'CLOSED'}
        q=safe(lambda: price(home,code,day,due,at,session,active))
        before=prior.get('symbols',{}).get(code,{})
        if b.get('policy')!=before.get('book',{}).get('policy') or b.get('revision')!=before.get('book',{}).get('revision'):
            before={}
        if phase=='PLAN':
            state=p['state']
        elif b['state'] in ('PREOPEN','INTRADAY','MARKED'):
            state='OK' if b['state']==phase else 'UNVERIFIED'
            if b['policy'] in paper.OPINION and p['state']!='OK':
                state='UNVERIFIED'
        else:
            state=b['state']
        if q['state'] in ('STALE','FAILED','CLOSE') and hm<'08:00':
            first='price'
        elif code==paper.OCI and obs['oci'].get('collect')=='FAILED':
            first='collect'
        elif code==paper.OCI and obs['oci'].get('verify')=='FAILED':
            first='verify'
        elif p['state'] not in ('OK','WAIT','CLOSED'):
            first='plan'
        elif state not in ('OK','WAIT','CLOSED'):
            first='book'
        elif q['state'] not in ('OK','WAIT'):
            first='price'
        else:
            first=None
        last=b.get('attemptAt') if state=='OK' and phase!='PLAN' else before.get('lastOk')
        obs['symbols'][code]=dict(plan=p,book=b,price=q,state=state,first=first,lastOk=last)
    if not session or manual:
        return obs
    def checkpoint(key,state,when=None):
        point=points.setdefault(key,dict(state=state,at=when or iso(at)))
        if state=='OK' and point['state']!='OK':
            point.setdefault('recoveredAt',iso(at))
        return point
    for key in ('account','early'):
        row=rows.get(key,{})
        target=('09' if opening=='10:00' else '08')+(':30' if key=='account' else ':38')
        if hm>=target and row.get('at','')[11:16]==target:
            r=checkpoint(key,row['state'].upper(),row['at'])
            r.update({k:v for k,v in row['values'].items() if k in ('count','total')})
    if '08:55'<=hm<'09:12' and obs['oci'].get('final') in ('PAPER_CHECKED','HOLD'):
        checkpoint('final','OK' if obs['oci']['final']=='PAPER_CHECKED' else 'HOLD')
    for key,begin,end,part in [('prices','07:40','08:00','price'),('plans','08:22','08:35','plan'),
                                ('preopen','08:52','09:12','book'),('intraday',opening[:2]+':12',f'{int(opening[:2])+1:02}:12','book'),
                                ('close','15:46','16:46','book')]:
        if not begin<=hm<end:
            continue

        states=[r[part]['state'] if part!='book' else r['state'] for code,r in obs['symbols'].items()
                if key!='plans' or code!=paper.OCI]
        wanted=len(states)
        ready=states.count('OK')
        r=checkpoint(key,'OK' if ready==wanted else 'RUNNING' if 'RUNNING' in states else 'UNKNOWN' if 'UNKNOWN' in states else 'HOLD')
        if 'UNKNOWN' not in states and 'count' not in r and r['at']==iso(at):
            r.setdefault('count',ready)
        r.setdefault('total',wanted)
    return obs
