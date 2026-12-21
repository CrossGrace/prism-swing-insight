"""Writer-only bridge to one local oneshot. No caller-supplied commands or paths."""
from datetime import datetime
import subprocess
from threading import Lock

from ..store import KST, connect, day, local_day
from .core import check

ROUTE = '/api/collection/reference'
UNIT = 'prism-agent-reference-collect.service'
_lock = Lock()


def inspect_job(root, target):
    with connect(root) as db:
        rows = db.execute("""SELECT entity,id,quality,inserted FROM summary
            WHERE source='WSL' AND day=? AND entity IN ('GLOBAL','KR.010060')
            ORDER BY inserted, id""",(target,))
        saved = {row['entity']:dict(row) for row in rows}
    complete = len(saved)==2 and all(row['quality']=='complete' for row in saved.values())
    return dict(target_date=target,decisionEligible=False,records=saved,
                status='COLLECTED' if complete else 'PARTIAL' if saved else 'MISSING')


def refresh(server, body):
    check(set(body)=={'target_date','symbol'} and body['symbol']=='010060')
    target = day(body['target_date'])
    at = server.store.clock()
    check(target==local_day(at),'WRONG_DATE',409)
    check(_lock.acquire(blocking=False),'BUSY',409)
    try:
        current = inspect_job(server.reference_root,target)
        if current['status']=='COLLECTED':
            return 200,current
        local = datetime.fromisoformat(at).astimezone(KST)
        cal = server.store.cal
        if local.weekday()>=5 or (cal.covers(target) and not cal.session(target)):
            return 200,current | dict(status='CLOSED')
        from tools.refresh_agent_references import window
        check(window('collect',local),'OUTSIDE_WINDOW',409)
        try:
            completed = subprocess.run(['/usr/bin/systemctl','--user','start',UNIT],
                stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL,timeout=360)
        except (subprocess.TimeoutExpired,OSError):
            check(False,'CHECK_STATUS',503)
        check(completed.returncode==0,'CHECK_STATUS',503)
        return 200,inspect_job(server.reference_root,target)
    finally:
        _lock.release()
