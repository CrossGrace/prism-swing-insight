"""Calendar gate and systemd heartbeat for the local Swing services."""
from datetime import datetime, timedelta
import os
import socket
import subprocess
import sys
import time
from zoneinfo import ZoneInfo

KST = ZoneInfo('Asia/Seoul')
START = {'feed': -15, 'practice': -9}


def watchdog():
    address = os.environ.get('NOTIFY_SOCKET')
    if address:
        with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as client:
            client.settimeout(1)
            client.sendto(b'WATCHDOG=1', '\0'+address[1:] if address.startswith('@') else address)


def window(job, now, session):
    if session is None:
        return None
    day = now.date().isoformat()
    opened, closed = (datetime.fromisoformat(day+'T'+session[k]+':00+09:00') for k in ('open', 'close'))
    if session['date'] != day or closed-opened <= timedelta(minutes=10):
        raise ValueError('calendar')
    return opened+timedelta(minutes=START[job]), closed


def main(job):
    from tools import swing_health
    now = datetime.now(KST)
    try:
        limits = window(job, now, swing_health.calendar_info(now)[1])
    except Exception:
        print('Session calendar unavailable', file=sys.stderr)
        return 6
    if not limits:
        return 0
    start, stop = limits
    while now < start:
        watchdog()
        time.sleep(min(10, (start-now).total_seconds()))
        now = datetime.now(KST)
    if now >= stop:
        return 0
    if job == 'feed':
        from tools import swing_feed as feed
        root = feed.ROOT
        if root.is_symlink() or (root.exists() and (
                root.stat().st_uid != os.getuid() or root.stat().st_mode & 0o077)):
            return 6
        if subprocess.check_output(['ss', '-Htn', 'dport = :21000']).strip():
            return 4
        return feed.main(['run', '--symbols', '010060'])
    if job == 'practice':
        from tools import swing_live_executor
        return swing_live_executor.main(['run', '--practice-amount', '7000000'])
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1]))
