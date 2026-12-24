"""A separate, price-only paper opinion. Never publish to the OCI decision session."""
from contextlib import contextmanager
from datetime import datetime
import fcntl
import os
import subprocess
import sys

from tools import selected_paper as p
from tools.local_luna import POLICY, decide, sha
from mi_service.store import KST, digest, encode, instant, local_day, require

START = {'005850':'08:28', '005930':'08:32', '010060':'08:44'}


def directory(home,ticker,day):
    root=p.folder(home,ticker)/'supplements'
    require(not root.is_symlink() and not (root/day).is_symlink())
    return root/day


@contextmanager
def decision_lock(ticker):
    if ticker != p.OCI:
        yield
        return
    # The normal 08:40 process has priority. Never overlap a model request.
    require(p.STATE.is_dir() and not p.STATE.is_symlink() and not (p.STATE/'decision.lock').is_symlink())
    with (p.STATE/'decision.lock').open('a') as lock:
        fcntl.flock(lock,fcntl.LOCK_EX|fcntl.LOCK_NB)
        yield


def original(home,ticker,day):
    if ticker==p.OCI:
        return p.STATE/'sessions'/day
    return p.folder(home,ticker)/'morning'/day


def verify(base,item,ticker,day,at):
    profile=p.checked(item['decisionModel'])
    req,reply=p.read(base/'request.json'),p.read(base/'answer.json')
    answer=reply['answer']
    require(item['mode']=='PAPER_ONLY' and item['decisionEligible'] is False
            and item['ticker']==ticker and item['date']==day and item['through']<day
            and item['ids']==answer['evidence_ids']==['PRICE'] and answer['links']==[]
            and item['source']==digest(reply) and item['answer']==answer
            and all(req[k]==reply[k]==profile[k] for k in ('model','effort'))
            and req['web'] is False and reply['web'] is False and reply['web_searches']==0
            and set(item['packet'])=={'PRICE'} and len(item['packet']['PRICE'])==20
            and req['prompt'].startswith(POLICY+'\n') and req['prompt'].endswith('\n'+encode(item['packet']))
            and sha(req['prompt'])==req['input_sha256']==reply['input_sha256']
            and item['priorClose']>0 and req['start']==reply['start']
            and instant(item['asOf'])<=instant(reply['start'])<=instant(reply['end'])
            <=instant(item['completed'])<=instant(at.isoformat()))
    if item['kind']=='PRICE_ONLY':
        require(instant(day+'T07:30:00+09:00')<=instant(item['asOf'])
                and instant(day+'T'+START[ticker]+':00+09:00')<=instant(reply['start'])
                and instant(item['completed'])<instant(day+'T08:50:00+09:00'))
    else:
        require(item['kind']=='RECONSTRUCTED' and day==p.FIRST
                and instant(item['asOf'])==instant(day+'T08:40:00+09:00')
                and local_day(reply['start'])>day)
    return item


def load(home,ticker,day,at):
    base=directory(home,ticker,day)
    path=base/'plan.json'
    if not os.path.lexists(path):
        return None
    return verify(base,p.read(path),ticker,day,at)


def refresh(home,ticker,seconds):
    require(home==p.HOME and seconds>=10)
    subprocess.run([sys.executable,'-B','-m','tools.watch_prices','sync',ticker],
                   timeout=min(90,seconds),capture_output=True,check=True)


def prepare(home,ticker,at,store,*,reconstruct=False,clock=lambda:datetime.now(KST),infer=decide,sync=refresh):
    today=at.date().isoformat()
    day=p.FIRST if reconstruct else today
    cutoff=instant(day+'T08:40:00+09:00')
    sessions=p.window(store,datetime.fromisoformat(cutoff).astimezone(KST))
    if not sessions or sessions[-1].date!=day:
        return 'CLOSED'
    deadline=at.replace(hour=8,minute=50,second=0,microsecond=0)
    require((reconstruct and day<today) or (not reconstruct and START[ticker]<=at.strftime('%H:%M')<'08:50'))
    with p.locked(home,ticker),decision_lock(ticker):
        # R4 stays the hourly comparison while R5 is the selected OCI book.
        if p.selection(home,ticker)['policy'] not in (p.REPRESENTATIVES[ticker],'r5'):
            return 'NOT_SELECTED'
        base=directory(home,ticker,day)
        if base.exists():
            return 'ALREADY_SAVED' if load(home,ticker,day,at) else 'INCOMPLETE'
        primary=original(home,ticker,day)
        if os.path.lexists(primary):
            require(not primary.is_symlink())
            return 'ALREADY_SAVED' if p.opinion(home,ticker,day,at) else 'INCOMPLETE'
        if ticker==p.OCI:
            status=p.STATE/'status'/day/'decision.json'
            if status.exists():
                row=p.read(status)
                require(row['date']==day and row['status']=='FAILED')
        if reconstruct:
            evidence,prior=p.prior_input(store,ticker,sessions[:-1],cutoff)
        else:
            # Reuse the existing read-only KIS synchronizer only on an input failure.
            try:
                evidence,prior,cutoff=p.preopen_input(home,ticker,at,store,sessions)
            except (OSError,KeyError,IndexError,ValueError):
                sync(home,ticker,int((deadline-clock()).total_seconds())-45)
                evidence,prior,cutoff=p.preopen_input(home,ticker,clock(),store,sessions)
        profile=p.decision_model(home,ticker)
        dispatch=clock()
        remaining=450 if reconstruct else min(450,int((deadline-dispatch).total_seconds())-10,
                                                490-int((dispatch-at).total_seconds()))
        require(remaining>0 and set(evidence)=={'PRICE'} and len(evidence['PRICE'])==20)
        answer=infer(base,evidence,model=profile['model'],effort=profile['effort'],web=False,timeout=remaining)
        reply=p.read(base/'answer.json')
        end=clock()
        require(instant(at.isoformat())<=instant(reply['start']))
        item=dict(mode='PAPER_ONLY',decisionEligible=False,ticker=ticker,date=day,through=sessions[-2].date,
                  kind='RECONSTRUCTED' if reconstruct else 'PRICE_ONLY',asOf=cutoff,completed=end.isoformat(),
                  priorClose=prior,packet=evidence,ids=['PRICE'],answer=answer,source=digest(reply),decisionModel=profile)
        verify(base,item,ticker,day,end)
        subprocess.run([p.NODE,'--no-warnings','--input-type=module','-e',
                        "import {plan} from './tools/pointb_session.mjs';import {readFileSync} from 'node:fs';"
                        "plan(JSON.parse(readFileSync(0,'utf8')),['PRICE']);"],
                       input=encode(answer).encode(),capture_output=True,check=True,timeout=10,env={'PATH':os.defpath})
        require(reconstruct or clock()<deadline)
        p.save(base/'plan.json',item)
        return item['kind']
