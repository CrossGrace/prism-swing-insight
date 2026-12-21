"""Isolated price-only retrospective study, never observed preopen evidence."""
import argparse
from pathlib import Path
import os
import subprocess
from statistics import median

from mi_service.store import day, decode, encode, require
from tools.local_luna import decide, write, sha, POLICY

# This historical study has a frozen provider in pin.json.
MODEL, EFFORT = 'gpt-6-luna', 'max'


def packet(history):
    last=history[-20:]
    base=last[-1][3]
    volume=median(r[4] for r in last) or 1
    return {'PRICE':[[round(p*100/base,2) for p in r[:4]]+[round(r[4]/volume,2)] for r in last]}


def run(source, root, limit, report=False):
    data=decode(source.read_bytes())
    require(data['ticker']=='010060' and data['version']==1)
    sessions=data['sessions']
    dates=[day(d) for d,_ in sessions]
    require(dates==sorted(set(dates)) and len(dates)>=2)
    root.mkdir(exist_ok=True,mode=0o700)
    require(not root.is_symlink() and not root.stat().st_mode & 0o077)
    pin=dict(source=sha(encode(data)),policy=sha(POLICY),model=MODEL,effort=EFFORT,mode='masked-price-only')
    lock=root/'pin.json'
    if not lock.exists():
        write(lock,pin)
    require(decode(lock.read_bytes())==pin)
    answers={}
    seen=set()
    history=[]
    dispatched=0
    for date,bars in sessions:
        if history:
            evidence=packet(history)
            dest=root/date
            if not dest.exists() and not report:
                if dispatched>=limit:
                    break
                decide(dest,evidence,model=MODEL,effort=EFFORT)
                dispatched+=1
            original=decode((dest/'request.json').read_bytes())
            result=decode((dest/'answer.json').read_bytes())
            require(sha(original['prompt'])==original['input_sha256']==result['input_sha256'])
            require(original['prompt'].startswith(POLICY+'\n') and original['prompt'].endswith('\n'+encode(evidence)))
            require(result['model']==MODEL and result['effort']==EFFORT and result['web_searches']==0)
            answers[date]=result['answer']
            require(not result['web'] and result['thread'] not in seen and not result['answer']['links'])
            seen.add(result['thread'])
            if not report:
                print(date,'recorded',len(seen),flush=True)
        rows=[b for b in bars if b[5]>0]
        history.append([rows[0][1],max(b[2] for b in rows),min(b[3] for b in rows),rows[-1][4],sum(b[5] for b in rows)])


    if report:
        require(len(seen)==len(dates)-1)
        cmd=[str(Path.home()/'.local/lib/node-v22.24.0/bin/node'),'--no-warnings','tools/pointb_session.mjs']
        job=subprocess.run(cmd,input=encode(dict(mode='study',dataset=data,answers=answers)).encode(),
                           capture_output=True,timeout=30,check=True)
        print(job.stdout.decode().strip())


if __name__=='__main__':
    os.umask(0o077)
    ap=argparse.ArgumentParser(description=__doc__)
    ap.add_argument('minutes',type=Path)
    ap.add_argument('root',type=Path)
    ap.add_argument('--limit',type=int,default=1)
    ap.add_argument('--report',action='store_true',help='Offline validation only, never dispatch')
    a=ap.parse_args()
    run(a.minutes,a.root,a.limit,a.report)
