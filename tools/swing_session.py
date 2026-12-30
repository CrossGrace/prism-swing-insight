"""Calendar gate and systemd heartbeat for the local Swing services."""
from datetime import datetime, timedelta
import os
import signal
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


def others():
    """The other stocks that trade real money. None as long as OCI is the only one."""
    try:
        from tools.swing_live_executor import Config
        from tools.swing_live_symbols import taking_part
        return taking_part(Config().root, lambda: datetime.now(KST))[1:]
    except Exception as exc:        # must not hold up OCI
        print('Other live stocks unknown', type(exc).__name__, file=sys.stderr)
        return []


def check_others(stocks, opened, reader, shared):
    """The daily check of each other stock with the login and the common rows of OCI. Returns the tickers with a GO."""
    from tools import swing_preflight
    go = set()
    for cfg in stocks:
        at = datetime.now(KST)
        if at >= opened:
            break
        try:
            result = swing_preflight.run_other(cfg.ticker, at, reader, shared)
        except Exception as exc:
            print(cfg.name, 'check failed', type(exc).__name__, file=sys.stderr)
            continue
        print(result['date'], cfg.name, result['decision'], flush=True)
        if result['decision'] == 'GO':
            go.add(cfg.ticker)
    return go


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
    result = login = began = None       # `began`: when the last checks of the other stocks began
    go = set()
    for offset in (None, 9, 5, 2):
        if offset is not None:
            target = opened-timedelta(minutes=offset)
            # A check of OCI that became due during those of the others is made up for, not left out.
            if datetime.now(KST) >= target and not (began and began < target):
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
        more = others() if retry else []
        if not result or result['decision'] != 'GO':
            login = swing_preflight.Login() if more else None
            result = swing_preflight.run(at, login) if more else swing_preflight.run(at)
            print(result['date'], result['decision'], flush=True)
        began = more and datetime.now(KST)
        left = [cfg for cfg in more if cfg.ticker not in go]
        if left:
            go |= check_others(left, opened, login and login.reader, result['checks'])
        if not retry or result['decision'] == 'GO' and all(cfg.ticker in go for cfg in more):
            break
    return 0


def live_start(opened):
    """Allow scheduled preflight retries without exhausting systemd's crash restart limit."""
    from tools import swing_live_executor as live
    root = live.Config().root
    now = datetime.now(KST)
    if not live_enabled():
        return 6
    more = [cfg.root for cfg in others()]

    def holds(folder):
        try:
            return live.exposed(folder, now.date().isoformat(), lambda: datetime.now(KST))
        except Exception:
            return True     # its own executor reports what is wrong with the records

    def go():
        return live.preflight(now, root) or any(live.preflight(now, folder) for folder in more)
    # Existing exposure must keep access to reconciliation and exits even during a NO_GO.
    if not live.exposed(root, now.date().isoformat(), lambda: datetime.now(KST)) and not any(map(holds, more)):
        while now < opened and not go():
            now = wait_until(min(now+timedelta(seconds=10), opened))
        if not live_enabled() or now.date() != opened.date():
            return 6
        if not go():
            return 0        # Nothing is held and nothing may be bought: a planned day without trades, not a fault.
    return live.main(['run','--live'])


def r5_start(day, late):
    """A start that failed before the first question, for example on one web page, is repeated by systemd.

    r5_session keeps every answer and never asks for a second one. Once it has asked, another start changes nothing.
    """
    from tools import r5_session, swing_live_r5
    from tools.swing_live_policy import Config
    more = approved()
    if late:
        return 0 if swing_live_r5.saved(Config.ticker, day) and all(planned(cfg.ticker, day) for cfg in more) else 6
    if more:
        return r5_together(day, more)
    return 6 if r5_session.main() else 0


def approved():
    """The other stocks that may buy. One that only still holds shares needs no plan."""
    def part(cfg):
        from tools.swing_live_executor import part_of
        try:
            return part_of(cfg, datetime.now(KST), lambda: datetime.now(KST))
        except Exception as exc:
            print(cfg.name, 'approval unreadable', type(exc).__name__, file=sys.stderr)
    return [cfg for cfg in others() if part(cfg)]


def planned(ticker, day):
    from tools.swing_live_executor import has_plan
    return has_plan(ticker, day)


def r5_together(day, stocks):
    """The session of OCI here, as always, then one process for each other stock at the same time.

    OCI goes first. Nine questions at once could reach a limit of the AI account, and OCI would lose its plan too.
    """
    from tools import r5_session
    last = datetime.fromisoformat(f'{day}T{r5_session.LAST_START}:00+09:00')
    end = last+timedelta(seconds=r5_session.TIMEOUT+30)
    children, codes, waiting = [], [], list(stocks)

    def start(cfg):
        try:
            children.append(subprocess.Popen([sys.executable, '-B', '-m', 'tools.swing_morning', '--symbol', cfg.ticker],
                                             start_new_session=True))
        except OSError as exc:
            print(cfg.name, 'session not started', type(exc).__name__, file=sys.stderr)
            codes.append(1)

    def running():
        return [child for child in children if child.poll() is None]
    try:
        while True:
            code = error = None
            try:
                code = r5_session.main()
            except Exception as exc:
                error = exc
                print('session of OCI failed', type(exc).__name__, file=sys.stderr)
            while waiting:      # also after an error of OCI
                start(waiting.pop(0))
            again = datetime.now(KST)+timedelta(seconds=60)
            # systemd repeats a failed start only after this process has ended. After a question nothing is repeated.
            if error is None or not running() or again >= last:
                break
            wait_until(again)
        while running() and datetime.now(KST) < end:
            wait_until(min(datetime.now(KST)+timedelta(seconds=5), end))
    finally:
        for child in running():
            os.killpg(child.pid, signal.SIGKILL)        # with its AI sessions
        codes += [child.wait() for child in children]
    if error is not None:
        raise error
    if code or not any(codes):
        return 6 if code else 0
    # systemd never repeats a 6. That is right after a question. A start that failed before one is worth another.
    return 1 if set(codes)-{0, 6} and datetime.now(KST) < last else 6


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


def recorded():
    """Every other stock with a live folder, also one that has left: its last days are still compared."""
    from tools import swing_alert
    try:
        from tools.swing_live_symbols import NAMES, config
        return [cfg for cfg in (config(ticker, swing_alert.LIVE) for ticker in NAMES)
                if cfg.root != swing_alert.LIVE and cfg.root.is_dir()]
    except Exception as exc:
        print('Other live stocks unknown', type(exc).__name__, file=sys.stderr)
        return []


def paper_of(cfg):
    from tools import selected_paper
    return selected_paper.HOME/cfg.ticker/'forward'


def other_report(cfg, session, now):
    """1 when the record that this stock has of today is damaged."""
    from tools import swing_daily
    try:
        if not (cfg.root/session['date']/'events.jsonl').exists():
            return 0
        print(cfg.name, end=' ')
        return swing_daily.report(cfg.root, session, now, paper_of(cfg))
    except Exception as exc:
        print(cfg.name, 'report failed', type(exc).__name__, file=sys.stderr)
        return 1


def late_reports(stocks, now, session):
    """The close report of the last day with a record, when the PC was off at its time and perhaps for days after it. The
    executor settles the orders of that day until the open, so not before."""
    from tools import swing_alert, swing_daily, swing_health
    from tools.swing_live_ledger import books
    if now.strftime('%H:%M') < session['open']:
        return
    for root, paper in [(swing_alert.LIVE, swing_daily.PAPER), *((cfg.root, paper_of(cfg)) for cfg in stocks)]:
        try:
            last = next(books(root, before=session['date']), None)
            if last and not os.path.lexists(last/'daily.json'):
                hours = swing_health.calendar_info(datetime.fromisoformat(last.name+'T12:00:00+09:00'))[1]
                swing_daily.report_late(root, hours, now, paper)
        except Exception as exc:        # must not hold up the alerts
            print('late report failed', type(exc).__name__, file=sys.stderr)


def executor_missing(cfg, faults, now, start, session):
    """What the monitor says when nobody trades for a stock that needs it. `cfg` is None for OCI alone."""
    from tools import swing_alert as alert
    # An executor that says itself that it cannot start needs no second alert.
    said = {alert.tag(key, cfg) for key in ('live.failing', 'live.cause')} & faults.keys()
    if now < start+timedelta(minutes=7) or said or not (
            alert.label(cfg) == 'OCI' and enabled('practice') or (alert.awaited(now, cfg) if cfg else alert.awaited(now))):
        return None
    who = f'[{cfg.name}] ' if cfg else ''
    if not (active('practice') or active('live')):
        return f'{who}{alert.label(cfg)} 실행기가 중지되었습니다.'
    if now >= start+timedelta(minutes=16) and not (alert.folder_of(cfg)/session['date']/'status.json').is_file():
        return f'{who}{alert.label(cfg)} 실행기 상태 기록이 없습니다.'
    return None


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
        damaged = 0
        try:
            missing = swing_daily.report(swing_alert.LIVE, session, now)
        finally:        # also when the report of OCI fails
            for cfg in recorded():
                damaged |= other_report(cfg, session, now)
        return (missing if enabled('practice') or swing_alert.awaited(now) else 0) or damaged
    if job == 'flows':
        from tools import swing_feed
        from tools.selected_paper import watched
        from tools.watch_prices import HOME
        return swing_feed.main(['flows','--symbols',*watched(HOME)])
    if job == 'preflight':
        return preflight_window(stop)
    if job == 'monitor':
        from tools import swing_alert, swing_events, watch_prices
        from tools.swing_daily import complete
        books = recorded()
        late_reports(books, now, session)
        complete(swing_alert.LIVE, now)
        for cfg in books:
            try:
                complete(cfg.root, now, paper_of(cfg))
            except Exception as exc:
                print(cfg.name, 'comparison failed', type(exc).__name__, file=sys.stderr)
        store = watch_prices.Store(watch_prices.HOME/'market')
        faults = swing_alert.faults(now)
        stocks = swing_alert.stocks(now)       # [None] for OCI alone
        through = swing_events.review_due(store.cal.sessions, session['date'], [cfg.ticker for cfg in stocks if cfg])
        notes = ['신규 매수 제한 일정을 갱신하십시오. 검토 기한 '+through] if through else []
        # From 08:00 of the trading day before: a later correction can have missed the reminder of that day.
        before = max((s.date for s in store.cal.sessions if s.date < session['date']), default=session['date'])
        since = datetime.fromisoformat(before+'T08:00:00+09:00')
        notes += filter(None, [swing_alert.service_year(now), *swing_alert.corrected_days(now, since)])
        if notes:
            faults['events'] = '\n[안내] '.join(notes)
        intraday = now < window('feed', now, session)[1]
        if intraday and now >= start+timedelta(minutes=1) and not active('feed'):
            faults['live.feed'] = swing_alert.FEED_DOWN if stocks[0] else swing_alert.FEED_LOST
        for cfg in stocks:
            text = executor_missing(cfg, faults, now, start, session) if intraday else None
            if text:
                faults[swing_alert.tag('live.executor', cfg)] = text
        if swing_alert.channel():
            print('Alert channel unavailable', *sorted(faults))
            return 0
        ok = swing_alert.update(faults, now)
        for cfg in stocks:
            try:
                ok = (swing_alert.fills(now, cfg=cfg) if cfg else swing_alert.fills(now)) and ok
            except Exception as exc:
                # A damaged ledger has its own alerts. It must not stop the checks below.
                print('Fill alert failed', type(exc).__name__, file=sys.stderr)
                ok = False
        try:
            ok = swing_alert.daily(now, session, stocks) and ok
        except Exception as exc:
            print('Day message failed', type(exc).__name__, file=sys.stderr)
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
        return feed.main(['run', '--symbols', '010060', *(cfg.ticker for cfg in others())])
    if job == 'practice':
        from tools import swing_live_executor
        return swing_live_executor.main(['run', '--practice-amount', '7000000'])
    return 2


if __name__ == '__main__':
    sys.exit(main(sys.argv[1]))
