"""Calendar gate and systemd heartbeat for the local Swing services."""
from datetime import datetime, timedelta
import os
import socket
import sqlite3
import subprocess
import sys
import time
from zoneinfo import ZoneInfo

from tools.swing_services.units import SLOTS, WITH_PC

KST = ZoneInfo('Asia/Seoul')
START = {'feed': -15, 'practice': -9, 'live': -9, 'preflight': -14, 'monitor': -15}
CALENDAR_RETRIES = 3     # of the monitor, 5 seconds apart. A store that is busy for a moment is no fault.
EARLY = 5       # minutes before its timer from which a job that started with the PC waits for its time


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
    if job == 'r5':
        from tools.r5_session import LAST_START     # no question to the AI from then on
        return tuple(datetime.fromisoformat(f'{day}T{clock}:00+09:00') for clock in (SLOTS[job], LAST_START))
    if job in ('report','flows'):
        return closed+timedelta(minutes=10), closed+timedelta(hours=5)
    if job == 'monitor':
        return opened+timedelta(minutes=START[job]), now.replace(hour=0, minute=0, second=0, microsecond=0)+timedelta(days=1)
    if job == 'preflight':
        return opened+timedelta(minutes=START[job]), opened
    return opened+timedelta(minutes=START[job]), closed


def enabled(job):
    result = subprocess.run(['systemctl','--user','is-enabled','prism-oci-'+job+'.timer'],
                            capture_output=True, text=True, timeout=5)
    if result.stdout.strip() not in ('enabled','disabled'):
        raise ValueError('unknown timer state')
    return result.stdout.strip() == 'enabled'


def active(job):
    return subprocess.run(['systemctl','--user','is-active','--quiet','prism-oci-'+job+'.service'],
                          timeout=5).returncode == 0


def live_enabled():
    return enabled('live') and not enabled('practice') and not active('practice')


def wait_until(target):
    now = datetime.now(KST)
    while now < target:
        watchdog()
        time.sleep(min(10, (target-now).total_seconds()))
        now = datetime.now(KST)
    return now


def prepare(opened, limit):
    """The exit code, 'timeout', or None after the open."""
    left = (opened-datetime.now(KST)).total_seconds()
    if left <= 0:
        return None
    try:
        result = subprocess.run([sys.executable, '-B', '-m', 'tools.swing_live_executor', 'prepare'],
                                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=min(left, limit))
    except subprocess.TimeoutExpired:
        print('Daily preparation timed out', file=sys.stderr)
        return 'timeout'
    return getattr(result, 'returncode', None)


def preflight_window(opened):
    """One cash freeze. A late decision or recovered alert must pass a fresh complete daily check."""
    from tools import swing_preflight
    retry, code = live_enabled(), None
    if retry:
        for attempt in range(3):
            code = prepare(opened, 90)
            # EX_TEMPFAIL is reserved for a failed inquiry before any freeze.
            if code != os.EX_TEMPFAIL or attempt == 2:
                break
            target = datetime.now(KST)+timedelta(seconds=60)
            if target >= opened or wait_until(target) >= opened or not live_enabled():
                break
    for offset in (None, 9, 5, 2):
        if offset is not None:
            target = opened-timedelta(minutes=offset)
            if datetime.now(KST) >= target:
                continue
            wait_until(target)
            if not live_enabled():
                break
            # The broker may be back. After a timeout the daily file may exist, but a second preparation cannot
            # change it: confirm() refuses an existing file and freeze() creates it only with O_EXCL.
            if code in (os.EX_TEMPFAIL, 'timeout'):
                code = prepare(opened, 40)      # short, so that the check two minutes before the open still runs
        at = datetime.now(KST)
        if at >= opened:
            break
        result = swing_preflight.run(at)
        print(result['date'], result['decision'], flush=True)
        if result['decision'] == 'GO' or not retry:
            break
    return 0


def live_start(opened):
    """Allow scheduled preflight retries without exhausting systemd's crash restart limit."""
    from tools import swing_live_executor as live
    root = live.Config().root
    now = datetime.now(KST)
    if not live_enabled():
        return 6
    # Existing exposure must keep access to reconciliation and exits even during a NO_GO.
    if not live.exposed(root, now.date().isoformat(), lambda: datetime.now(KST)):
        while now < opened and not live.preflight(now, root):
            now = wait_until(min(now+timedelta(seconds=10), opened))
        if not live_enabled() or now.date() != opened.date():
            return 6
        if not live.preflight(now, root):
            return 0        # Nothing is held and nothing may be bought: a planned day without trades, not a fault.
    return live.main(['run','--live'])


def r5_start(day, late):
    """A start that failed before the first question, for example on one web page, is repeated by systemd.

    r5_session keeps every answer and never asks for a second one. Once it has asked, another start changes nothing.
    """
    from tools import r5_session, swing_live_r5
    from tools.swing_live_policy import Config
    if late:
        return 0 if swing_live_r5.saved(Config.ticker, day) else 6
    return 6 if r5_session.main() else 0


def calendar_lost(now):
    """No job can work without the calendar. Only the monitor can tell the user."""
    try:
        from tools import swing_alert
        if swing_alert.channel():
            print('Alert channel unavailable', file=sys.stderr)
        else:
            swing_alert.update(swing_alert.faults(now), now)
    except Exception as exc:
        print('Calendar alert failed', type(exc).__name__, file=sys.stderr)


def main(job):
    from tools import swing_health
    now = datetime.now(KST)
    if job in WITH_PC:
        hour, minute = map(int, SLOTS[job].split(':'))
        if now.hour*60+now.minute < hour*60+minute-EARLY:
            return 0        # Started with the PC. The timer of the day is still to come.
    left = CALENDAR_RETRIES if job == 'monitor' else 0       # systemd does not repeat the monitor
    while True:
        try:
            session = swing_health.calendar_info(now)[1]
            limits = window(job, now, session)
            break
        except Exception as exc:
            if left:
                left -= 1
                now = wait_until(datetime.now(KST)+timedelta(seconds=5))
                continue
            print('Session calendar unavailable', file=sys.stderr)
            if job == 'monitor':
                calendar_lost(now)
            return 1 if isinstance(exc, (OSError, sqlite3.Error)) else 6     # a busy store is worth another try
    if not limits:
        return 0
    start, stop = limits
    if job == 'monitor' and now < start:
        return 0
    now = wait_until(start)
    if job == 'r5':
        return r5_start(session['date'], now >= stop)
    if now >= stop:
        return 0
    if job == 'report':
        from tools import swing_daily, swing_alert
        missing = swing_daily.report(swing_alert.LIVE, session, now)
        return missing if enabled('practice') or swing_alert.awaited(now) else 0
    if job == 'flows':
        from tools import swing_feed
        return swing_feed.main(['flows','--symbols','010060','005850','005930'])
    if job == 'preflight':
        return preflight_window(stop)
    if job == 'monitor':
        from tools import swing_alert, swing_events, watch_prices
        from tools.swing_daily import complete
        complete(swing_alert.LIVE, now)
        store = watch_prices.Store(watch_prices.HOME/'market')
        faults = swing_alert.faults(now)
        if swing_events.review_due(store.cal.sessions, session['date']):
            faults['events'] = '신규 매수 제한 일정을 갱신하십시오. 검토 기한 '+swing_events.CALENDAR['through']
        intraday = now < window('feed', now, session)[1]
        if intraday and now >= start+timedelta(minutes=1) and not active('feed'):
            faults['live.feed'] = swing_alert.FEED_LOST
        # An executor that says itself that it cannot start needs no second alert.
        if (intraday and now >= start+timedelta(minutes=7) and not {'live.failing', 'live.cause'} & faults.keys()
                and (enabled('practice') or swing_alert.awaited(now))):
            if not (active('practice') or active('live')):
                faults['live.executor'] = 'OCI 실행기가 중지되었습니다.'
            elif now >= start+timedelta(minutes=16) and not (swing_alert.LIVE/session['date']/'status.json').is_file():
                faults['live.executor'] = 'OCI 실행기 상태 기록이 없습니다.'
        if swing_alert.channel():
            print('Alert channel unavailable', *sorted(faults))
            return 0
        ok = swing_alert.update(faults, now)
        try:
            ok = swing_alert.fills(now) and ok
        except Exception as exc:
            # A damaged ledger has its own alerts. It must not stop the checks below.
            print('Fill alert failed', type(exc).__name__, file=sys.stderr)
            ok = False
        if swing_alert.tested(swing_alert.load(), now) is False:
            ok = swing_alert.test(now) and ok
        return int(not ok)
    if job == 'live':
        from tools import swing_live_executor as live
        try:
            return live_start(start-timedelta(minutes=START['live']))
        except BlockingIOError:
            raise       # another executor is running and reports for itself
        except Exception as exc:
            # Nobody else would say that no executor is running. A status it did publish today keeps its figures and
            # shows its age instead. Only a known cause is added.
            cfg = live.Config()
            status = cfg.root/session['date']/'status.json'
            published = live.control(status) or {}
            if not status.exists() or published.get('failing') is True:
                live.report_failure(cfg, lambda: datetime.now(KST), exc=exc)
            elif published and isinstance(exc, live.Stopped):
                live.save(status, dict(published, cause=exc.cause))
            raise
    if job == 'feed':
        from tools import swing_feed as feed
        root = feed.ROOT
        if root.is_symlink() or (root.exists() and (
                root.stat().st_uid != os.getuid() or root.stat().st_mode & 0o077)):
            return 6
        if subprocess.check_output(['ss', '-Htn', 'state', 'established', 'dport = :21000']).strip():
            return 4
        return feed.main(['run', '--symbols', '010060'])
    if job == 'practice':
        from tools import swing_live_executor
        return swing_live_executor.main(['run', '--practice-amount', '7000000'])
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1]))
