"""Daily GO or NO_GO for real orders. Inquiries only: nothing here can order, approve or arm.

One failed or unknown check means NO_GO, for the one-share test as well. There is no option to skip one.
The eight checks of the plan map to these ids:
1 session events stock / 2 daily_bar preopen_data / 3 broker_* / 4 reconcile / 5 ai_decision
6 loss_limit kill_switch / 7 alert sleep disk clock / 8 approval
"""
import argparse
import copy
from datetime import datetime, timedelta
import fcntl
import os
from pathlib import Path
import re
import shutil
import math
import stat
import subprocess
import time
from types import SimpleNamespace

from mi_service.dbv1.core import Store
from mi_service.store import digest, instant
from tools import selected_paper as paper
from tools.swing_events import CALENDAR, later_days, no_buy_days, reviewed
from tools import swing_alert as alert
from tools import swing_health as h
from tools import swing_observation as observation
from tools.pointb_local import OPTIONAL, save
from tools.swing_equity import inspect_equity, settlement_matches
from tools.watch_prices import labels, token

OCI = h.OCI
IDS = ('session', 'events', 'stock', 'daily_bar', 'preopen_data', 'broker_login', 'broker_balance', 'broker_cash',
       'broker_debt', 'broker_orders', 'reconcile', 'ai_decision', 'loss_limit', 'kill_switch', 'alert', 'sleep',
       'disk', 'clock', 'approval', 'system_ready')
EVENTS_REVIEWED = (CALENDAR['from'], CALENDAR['through'])
# About the PC and the day, not about a stock. Asked once, for OCI, and copied to every other stock.
COMMON = ('alert', 'sleep', 'disk', 'clock')
PACKET = dict(flow='수급', kospi='코스피', kosdaq='코스닥', fred='미국 자료')      # blocks r5_packet.load() can do without
NO_LOGIN = '한투에 접속하지 않아 확인하지 못했습니다.'
MIN_FREE_GB = 5
MAX_CLOCK_OFFSET = 2.0
WINDOWS = '/mnt/c/Windows/System32/'
STANDBY, HIBERNATE = '29f6c1db-86da-48c5-9fdb-f2b67b1f44da', '9d7815a6-7ee4-497e-8888-515a05f02364'


class KisReader:
    """The only production broker client here. The transport refuses anything but OAuth and GET."""
    ticker = OCI

    def __init__(self):
        self.ids = h.inquiry_ids()
        if not self.ids:
            raise ValueError('unconfigured')
        opener = h.build_opener(h.ProxyHandler({}), h.NoRedirect())
        self.client = h.minute_client()
        self.client._opener = self.read_only(opener)
        self.client._request_interval = .35
        token(self.client)

    def other(self, ticker):
        """The same login for another stock."""
        reader = copy.copy(self)
        reader.ticker = ticker
        return reader

    @staticmethod
    def read_only(opener):
        def send(req, timeout):
            if not (req.get_method() == 'GET' and req.full_url.startswith(h.BASE_URL+'/uapi/domestic-stock/v1/')
                    or req.get_method() == 'POST' and req.full_url == h.BASE_URL+'/oauth2/tokenP'):
                raise PermissionError('read only')
            reply = opener.open(req, timeout=min(5, timeout))
            if reply.headers.get('tr_cont', '').strip() in ('F', 'M'):
                # A truncated list could hide a holding or an order.
                reply.close()
                raise ValueError('pagination')
            return reply
        return send

    @staticmethod
    def ask(fn, *args):
        try:
            return fn(*args)
        except h.KISHTTPError as exc:
            if exc.status != 500 or exc.code != 'EGW00300':
                raise
            return fn(*args)

    def restricted(self):
        error = self.ask(h.snapshot, self.client, self.ticker, 'J')[2]
        if error and error['reason'] != 'restricted':
            raise ValueError('identity')
        return error is not None

    def holding(self):
        rows = [r for r in self.ask(h.inquire_balance, self.client, self.ids)['output1'] if r['pdno'] == self.ticker]
        if not rows:
            return 0, None
        if len(rows) != 1 or not re.fullmatch(r'\d+(\.\d+)?', rows[0]['pchs_avg_pric']):
            raise ValueError('holding')
        return h.number(rows[0]['hldg_qty']), float(rows[0]['pchs_avg_pric'])

    def matches(self, root, arm):
        from tools.swing_live_executor import binding
        return binding(root, self) == arm['binding']

    def money(self):
        return self.ask(inspect_equity, self.client, self.ticker)

    def open_orders(self, day):
        rows = self.ask(h.kis, self.client, 'trading/inquire-psbl-rvsecncl', 'TTTC0084R', dict(
            **self.ids, INQR_DVSN_1='1', INQR_DVSN_2='0', CTX_AREA_FK100='', CTX_AREA_NK100=''))['output']
        if not isinstance(rows, list):
            raise ValueError('orders')
        # A missing cancellable order does not imply an empty daily order book.
        from tools.swing_live_kis import daily_orders

        def get(api, tr, **params):
            return self.ask(h.kis, self.client, 'trading/' + api, tr, dict(**self.ids, **params))

        cancellable = sum(r['pdno'] == self.ticker and h.number(r['psbl_qty']) > 0 for r in rows)
        resting = sum(o['remaining'] != 0 for o in daily_orders(get, self.ticker, day))     # None: could not be read
        if resting != cancellable:
            raise ValueError('order lists disagree')
        return resting


class Login:
    """The reader of one check of OCI, kept for the other stocks. None when nobody logged in."""
    reader = None

    def __call__(self):
        self.reader = KisReader()
        return self.reader


def label(ticker):
    from tools.swing_live_symbols import NAMES
    return 'OCI' if ticker == OCI else NAMES[ticker]


def need(value, kind):
    """Reject a missing or mistyped value. The caller's check then reports unknown, never zero."""
    if isinstance(value, bool) and kind is not bool or not isinstance(value, kind):
        raise ValueError('unknown value')
    if isinstance(value, float) and not math.isfinite(value):
        raise ValueError('non-finite')
    return value


def command(*argv):
    """A Windows program sometimes cannot be started from WSL. It is asked once more, and never counted as an answer.

    WSL then waits ten seconds, prints its own error and ends with 1, the code `reg` uses for "not found".
    """
    for last in (False, True) if argv[0].startswith(WINDOWS) else (True,):
        try:
            run = subprocess.run(argv, timeout=10, capture_output=True, check=False, env=dict(os.environ, LC_ALL='C'))
        except subprocess.TimeoutExpired:
            if last:
                raise
            continue
        if not re.search(rb'WSL \([^)]*\) ERROR', run.stderr or b''):
            return run
    raise ValueError('not started')


def output(*argv):
    run = command(*argv)
    if run.returncode:
        raise ValueError('command')
    return run.stdout.decode('utf-8', 'replace')


def pc_sleep():
    text = output(WINDOWS+'powercfg.exe', '/q', 'SCHEME_CURRENT', 'SUB_SLEEP').lower()
    timers = []
    for guid in (STANDBY, HIBERNATE):
        block = re.split(r'[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}', text.split(guid, 1)[1])[0]
        # minimum, maximum, increment, mains, battery
        values = [int(v, 16) for v in re.findall('0x([0-9a-f]{8})', block)]
        if len(values) != 5:
            raise ValueError('powercfg')
        timers.append(values[3])
        # Linux on WSL may not expose the Windows battery.
        if values[4]:
            battery = output(WINDOWS+'WindowsPowerShell/v1.0/powershell.exe', '-NoProfile', '-NonInteractive',
                             '-Command', '$ErrorActionPreference="Stop"; @(Get-CimInstance Win32_Battery).Count')
            if int(battery.strip()) != 0:
                timers.append(values[4])
    if any(timers):
        return False, 'PC가 일정 시간 뒤 절전 상태로 들어가도록 설정되어 있습니다.'
    pending = command(WINDOWS+'reg.exe', 'query',
                      r'HKLM\SOFTWARE\Microsoft\Windows\CurrentVersion\WindowsUpdate\Auto Update\RebootRequired')
    if pending.returncode == 0:
        return False, 'Windows 업데이트가 재시작을 기다리고 있습니다. 장중에 PC가 꺼질 수 있습니다.'
    if pending.returncode != 1:
        raise ValueError('reg')
    # Return a boolean only. Never print a Windows login or the scheduled task's arguments.
    logged_in = output(WINDOWS+'WindowsPowerShell/v1.0/powershell.exe', '-NoProfile', '-NonInteractive',
                       '-Command', '$ErrorActionPreference="Stop"; '
                       '$runtime=Get-ScheduledTask -TaskName "PRISM-WSL-LocalRuntime"; '
                       '[bool]((Get-CimInstance Win32_ComputerSystem).UserName -eq '
                       '[System.Security.Principal.WindowsIdentity]::GetCurrent().Name -and '
                       '$runtime.State -eq "Running" -and $runtime.Settings.ExecutionTimeLimit -eq "PT0S")').strip()
    if logged_in == 'False':
        return False, 'Windows 로그인 상태 또는 WSL 유지 작업이 정상 조건과 다릅니다.'
    if logged_in != 'True':
        return None, 'Windows 로그인과 WSL 유지 작업을 확인하지 못했습니다.'
    return True, '자동 절전이 꺼져 있고 WSL 유지 작업이 실행 중입니다. 장중 로그아웃이나 수동 절전을 피하십시오.'


def disk(root):
    # WSL reports the size of its virtual disk. The Windows drive that stores it can fill up first.
    text = output(WINDOWS+'reg.exe', 'query', r'HKCU\Software\Microsoft\Windows\CurrentVersion\Lxss',
                  '/s', '/v', 'BasePath')
    drives = {'/mnt/'+d.lower() for d in re.findall(r'BasePath\s+REG_SZ\s+(?:\\\\\?\\)?([A-Za-z]):', text)}
    if not drives or not all(os.path.ismount(d) for d in drives):
        raise ValueError('host drive')
    free = min(shutil.disk_usage(p).free for p in (root, *drives)) // 2**30
    return free >= MIN_FREE_GB, f'WSL과 Windows 디스크 중 작은 쪽의 여유가 {free}GB입니다.'


def clock(at):
    offset = re.search(r'Offset: ([+-]?[\d.]+)(us|ms|s)\s', output('timedatectl', 'timesync-status'))
    last = re.search(r'DestinationTimestamp=\w+ ([\d-]{10}) ([\d:]{8}) KST', output('timedatectl', 'show-timesync'))
    seconds = abs(float(offset[1])) * {'us': 1e-6, 'ms': 1e-3, 's': 1}[offset[2]]
    age = at-datetime.fromisoformat(last[1]+'T'+last[2]+'+09:00')
    if not timedelta(seconds=-10) <= age <= timedelta(minutes=40):
        return None, '최근 40분 안에 시계를 맞춘 기록이 없어 오차를 알 수 없습니다.'
    return seconds <= MAX_CLOCK_OFFSET, f'PC 시계와 표준 시각의 차이가 {seconds:.1f}초입니다.'


def read_approval(folder, at):
    # The executor owns the complete private approval schema. No fallback for missing modules.
    from tools.swing_live_executor import approval
    from tools.swing_live_symbols import ticker_of
    return approval(folder, at, ticker_of(folder.parent))


def system_ready(at, root, policy):
    from tools.swing_live_executor import system_ready as ready
    return ready(at, root, policy)


def check_prior_halts(root, record, state):
    """Only an explicit review in the same live book can clear a carried halt."""
    from tools.swing_live_ledger import LIVE, Ledger, Stopped, books, closed
    from tools.swing_live_r6 import book as book_of
    own = book_of(LIVE, record.get('policy'))
    reviewed = set()
    if 'REVIEWED' in state.hits:
        reviewed.add(own)
    for folder in books(root, before=record['date']):
        try:
            ledger = Ledger(folder, None, lambda: None)
        except Stopped:
            if closed(folder, {own}):
                continue
            raise
        if ledger.torn:
            raise ValueError('incomplete ledger')
        affected = {e['book'] for e in ledger.events if e['book'].startswith(LIVE+'/')
                    and (e['type'] == 'halt' or e.get('carryHalt'))}
        for book in affected - reviewed:
            old = Ledger(folder, book, lambda: None).state
            if old.halt:
                raise ValueError('unresolved previous halt')
            if 'REVIEWED' in old.hits:
                reviewed.add(book)
    return record


def last_live(root, day, *, warnings=None):
    """Newest executor record that could have moved real money, or None if there has never been one."""
    from tools.swing_live_symbols import ticker_of
    folders = [p for p in root.iterdir() if p.is_dir() and re.fullmatch(r'\d{4}-\d\d-\d\d', p.name) and p.name <= day]
    for folder in sorted(folders, reverse=True):
        try:
            data = alert.read(folder/'status.json')
        except FileNotFoundError:
            if (folder/'events.jsonl').exists():
                raise ValueError('status missing') from None
            continue
        if data['version'] != 1 or data['date'] != folder.name or data['ticker'] != ticker_of(root) or data['mode'] not in ('DRY_RUN', 'LIVE', 'HALTED'):
            raise ValueError('status')
        from tools.swing_live_ledger import LIVE, PRACTICE, Ledger, Stopped, closed, finished_trial
        from tools.swing_live_policy import ONE_SHARE, R4
        from tools.swing_live_a1 import MORNING, book as book_of
        # Both executors publish to the same file. A stale status must never
        # conceal a real halt, even after the approval expired.
        policy = data.get('policy')
        live_book = book_of(LIVE, policy)
        book = live_book if data['mode'] == LIVE else book_of(PRACTICE, policy)

        def core(held):
            return dict(core=dict(qty=held['core']['qty'])) if held and held.get('core') else {}

        def record(state):
            # The next morning or a review can finish the orders of a day after its last status. Then the ledger answers,
            # unless the status shows an order that it does not have.
            finished = any(e['book'] == live_book and e['type'] in ('fill', 'closed', 'manual')
                           and datetime.fromisoformat(e['at']) > datetime.fromisoformat(data['at']) for e in ledger.events)
            listed, held = data['openOrders'], state.position
            if not finished or not isinstance(listed, list) or any(o.get('id') not in state.orders for o in listed):
                return check_prior_halts(root, data, state)
            return check_prior_halts(root, dict(
                data, position=held and {k: held[k] for k in ('qty', 'avg', 'stage')}, **core(held),
                openOrders=[dict(id=o.id, state=o.state) for o in state.open()]), state)
        try:
            ledger = Ledger(folder, book, lambda: None)
        except Stopped:
            if data['mode'] == PRACTICE and folder.name < day and closed(folder):
                continue
            raise
        books = {event['book'] for event in ledger.events}
        real = {name for name in books if not name.startswith(PRACTICE+'/')}
        # A one-share test that ended flat leaves nothing for practice or another policy to manage later the same day.
        trial = f"{LIVE}/{ONE_SHARE}"
        if trial in real and (data['mode'] == PRACTICE or policy in (R4, *MORNING)) and finished_trial(folder, lambda: None):
            real.discard(trial)
            books.discard(trial)
        if ledger.torn or real - {live_book}:
            raise ValueError('ambiguous ledger')
        if data['mode'] == LIVE:
            if ledger.state.halt:
                raise ValueError('unresolved halt')
            # Nothing was traded or measured that day, so the record before it still stands. Figures without
            # a session mean that the ledger was lost. Such a day is never skipped.
            if not ledger.state.session and data['pnl']['total'] is None:
                continue
            return record(ledger.state)
        if data['mode'] == PRACTICE:
            if real:
                raise ValueError('ambiguous status')
            continue
        if policy not in (ONE_SHARE, R4, *MORNING):
            raise ValueError('unknown policy')
        if not need(data['armed'], bool) and books == {book} and ledger.state.halt:
            if warnings is not None and not warnings:
                warnings.append(f'{folder.name} 연습 중 정지 기록이 있습니다.')
            continue
        state = Ledger(folder, live_book, lambda: None).state
        if folder.name == day or ledger.state.halt:
            raise ValueError('unresolved halt')
        if not state.session and not state.halt and data['pnl']['total'] is None:
            continue        # No session. It showed the halt of the day before, which must be reviewed there.
        if not real or state.halt or 'REVIEWED' not in state.hits or state.open():
            raise ValueError('unresolved halt')
        return record(state)
    return None


def reconcile(holding, orders, record, day, ticker=OCI):
    qty, average = holding
    position = record['position'] if record else None
    expected = need(position['qty'], int) if position is not None else 0
    if qty != expected:
        return False, f'증권사의 {label(ticker)} 보유 수량이 실행기 기록과 다릅니다.'
    if qty and abs(average-need(position['avg'], (int, float))) > average*.005:
        return False, f'증권사의 {label(ticker)} 평균 매수가가 실행기 기록과 다릅니다.'
    # Every order must be resolved before a fresh approval. Equal counts do not establish identity.
    if record and not isinstance(record['openOrders'], list):
        raise ValueError('orders')
    if orders or record and record['openOrders']:
        return False, f'증권사의 {label(ticker)} 미체결 주문이 실행기 기록과 다릅니다.'
    return True, '증권사 보유분과 미체결 주문이 실행기 기록과 같습니다.'


def kept_name(kept, ticker, core=None):
    """The way of shares without a stop, from the status record. `core` is its entry about the shares that H1 never sells."""
    from tools.swing_live_approval import way_name
    return way_name('r10', ticker, (core or {}).get('qty', 0)) if kept.get('policy') == 'r10' else 'A1 공격형'


def loss_limit(record, day, arm):
    if record is None:
        return True, '실주문 기록이 없어 누적 손실이 없습니다.'
    hit = record['limits']['hit']
    if hit not in (None, 'TOTAL', 'DAY'):
        raise ValueError('unknown limit')
    kept = (record['position'] or {}).get('a1') or {}
    if kept.get('rebased'):
        return False, f"분할이나 증자 뒤라 {kept_name(kept, record.get('ticker'), record.get('core'))}으로 산 주식의 손익을 모릅니다. 새로 사지 않습니다."
    if record['date'] < day and hit == 'TOTAL' and arm and arm['reapproved'] is True:
        return True, '이전 누적 손실 한도 도달 후 오늘 다시 승인했습니다.'
    limit = need(record['limits']['totalLoss'], (int, float))
    if limit <= 0:
        raise ValueError('limit')
    if hit == 'TOTAL' or need(record['pnl']['total'], (int, float)) <= -limit:
        return False, '누적 손실이 한도에 도달했습니다.'
    if record['date'] == day:
        daily = need(record['limits']['dayLoss'], (int, float))
        if daily <= 0:
            raise ValueError('limit')
        if hit == 'DAY' or need(record['pnl']['day'], (int, float)) <= -daily:
            return False, '하루 손실이 한도에 도달했습니다. 신규 매수를 중단합니다.'
    return True, '손실 한도에 걸리지 않았습니다.'


def kill_switch(root, day):
    from tools.swing_live_approval import killed
    if killed(root):
        return False, '비상 정지가 켜져 있습니다.'
    # lexists() also hides permission errors, so prove that the folder is readable.
    os.listdir(root)
    try:
        today = alert.read(root/day/'status.json')
    except FileNotFoundError:
        return True, '비상 정지가 꺼져 있습니다.'
    # An executor that could not start is no halt. If it starts after all, this check must not keep it from buying.
    if today.get('failing') is not True and (today['mode'] == 'HALTED' or today['halt'] is not None):
        return False, '오늘 실행기가 정지한 상태입니다.'
    return True, '비상 정지가 꺼져 있습니다.'


def anchor(previous, at, ticker=OCI):
    """R4 and R5 price the ladder from the last continuous minute (15:19) of the watchlist store, not the daily close.

    Nobody trades in some minutes of a wild day. They are no gap once a collection of the finished day found them empty.
    """
    store, cutoff = Store(h.watch.HOME/'market'), instant(at.isoformat())
    session = store.cal.session(previous)
    bars, expected = paper.history(store, ticker, [session], cutoff)[previous], labels(session, cutoff)
    if paper.validate_span(bars, expected):
        proof = paper.collected(h.watch.HOME, ticker, previous)
        if not proof or proof[1:] != [expected[-1], digest(sorted(set(expected)-{b[0] for b in bars}))]:
            raise ValueError('minute gaps')
    return bars[-1][4]


def preopen_data(day):
    states = []
    records = {}
    for name, ready, title in (('collect', 'COLLECTED', '수집'), ('verify', 'VERIFIED', '검증')):
        try:
            row = alert.read(h.PAPER/'status'/day/(name+'.json'))
        except FileNotFoundError:
            return None, f'오늘 장전 자료 {title} 기록이 없습니다.'
        if row['date'] != day or row['status'] == 'RUNNING':
            return None, f'오늘 장전 자료 {title}이 끝나지 않았습니다.'
        records[name] = row
        states.append((row['status'] == ready, title, row.get('missing')))
    verified, collected = records['verify'], records['collect']
    gaps = verified.get('missing')
    # Only a validated, complete issuer block can survive a missing macro section.
    if (verified['status'] == 'PARTIAL' and isinstance(gaps, list) and gaps
            and set(gaps) <= OPTIONAL and verified.get('records', {}).get('KR.010060')
            and verified.get('inputs', {}).get('today') == 7-len(set(gaps)-{'FRED'})
            and not verified['inputs'].get('issue')
            and (collected['status'] == 'COLLECTED' or
                 (collected['status'] in ('FAILED', 'PARTIAL') and collected.get('missing')
                  and set(collected['missing']) <= set(gaps)))):
        return True, '자료 부족 · 거시·해외 참고 자료 일부가 없습니다. 기업 자료 네 항목을 확인했습니다.'
    for ready, title, missing in states:
        if not ready:
            count = f' 빠진 항목은 {len(missing)}개입니다.' if isinstance(missing, list) else ' 빠진 항목은 확인하지 못했습니다.'
            return False, f'오늘 장전 자료 {title}이 정상으로 끝나지 않았습니다.'+count
    return True, '오늘 장전 자료를 모두 수집하고 검증했습니다.'


def r5_decision(day, at, price, name='R5', ticker=OCI):
    from tools.swing_live_r5 import saved
    try:
        plan = saved(ticker, day)
    except (KeyError, TypeError, ValueError):
        return False, f'{name}의 오늘 계획이 유효하지 않습니다.'
    if plan is None or instant(plan['completed']) > instant(at.isoformat()):
        return None, f'{name}의 오늘 계획이 없습니다.'
    if price is None:
        return None, f'전일 기준가를 몰라 {name} 계획의 기준가와 비교하지 못했습니다.'
    if plan['priorClose'] != price:
        return False, f'{name} 계획에 쓴 기준가가 오늘 검증한 값과 다릅니다.'
    return True, f'{name}의 오늘 계획이 유효합니다.'+(' 오늘은 신규 매수를 쉽니다.' if plan['status'] != 'ALLOW' else '')


def packet_data(ticker, day, at):
    """The issuer records belong to R4. Another stock needs what its own morning session was given today."""
    from tools.swing_live_r5 import path
    try:
        status = alert.read(path(ticker, day).parent/'packet-status.json')
    except FileNotFoundError:
        return None, '오늘 아침 AI에게 준 자료의 기록이 없습니다.'
    written = datetime.fromisoformat(status['at']).astimezone(h.KST)
    if written.date().isoformat() != day or written > at:
        return None, '아침 AI에게 준 자료의 기록이 오늘 것이 아닙니다.'
    gone = [PACKET[block.partition(':')[0]] for block in status['missing']]
    return True, '오늘 아침 AI에게 준 자료가 있습니다.'+(f" 빠진 참고 자료: {', '.join(gone)}." if gone else '')


def ai_decision(day, at, price, policy=None, ticker=OCI):
    if policy in ('r5', 'r6', 'r7', 'a1', 'r10'):
        return r5_decision(day, at, price, policy.upper(), ticker)
    if ticker != OCI:
        return False, f'{label(ticker)} 종목은 R5, R6, R7, A1, R10으로만 매매합니다.'
    state = observation.plan(h.watch.HOME, h.PAPER, OCI, day, at, set())['state']
    if state in ('WAIT', 'UNKNOWN'):
        return None, '오늘 AI 판단 기록이 없습니다.'
    if state != 'OK':
        return False, '오늘 AI 판단이 실패했거나 유효하지 않습니다.'
    if price is None:
        return None, '전일 기준가를 몰라 AI 판단의 기준가와 비교하지 못했습니다.'
    plan = alert.read(h.PAPER/'sessions'/day/'plan.json')
    checked = alert.read(h.PAPER/'status'/day/'verify.json')
    if (plan['date'] != day or plan['priorClose'] != price or not checked['records']
            or plan['records'] != checked['records']):
        return False, 'AI 판단에 쓴 기준가나 자료가 오늘 검증한 값과 다릅니다.'
    return True, 'AI 판단이 오늘 것이고 유효합니다.'


def closed_today(at):
    """Whether today's look at the broker's register calls the exchange closed today. Written by tools/watch_calendar.py."""
    try:
        look = alert.read(h.watch.HOME/'calendar-check.json')
        return (datetime.fromisoformat(look['at']).astimezone(at.tzinfo).date() == at.date()
                and any(r['date'] == at.date().isoformat() and r['now'] is False for r in look['changed']))
    except (OSError, ValueError, KeyError, TypeError):
        return False


def evaluate(at, connect, root, ticker=OCI, shared=()):
    """Run every check. One failure never hides another, and an error is unknown, not a pass.

    `shared` are the finished rows of OCI in a check of another stock.
    """
    from tools.swing_live_ledger import Stopped
    day, rows, known, started = at.date().isoformat(), {}, {}, time.monotonic()

    copied = {row['id']: row for row in shared if row['id'] in COMMON}

    def check(key, fn):
        if key in copied:
            rows[key] = copied[key]
            return
        try:
            ok, reason = fn()
        except (h.KISHTTPError, h.BrokerRejected) as exc:
            ok, reason = False, f'증권사 조회에 실패했습니다(코드 {h.broker_code(exc.code)}).'
        except Stopped as exc:
            ok, reason = None, exc.text
        except Exception as exc:
            # Exception text can carry private details. Keep the type only.
            ok, reason = None, f'확인하지 못했습니다({type(exc).__name__}).'
        rows[key] = dict(id=key, ok=ok if type(ok) is bool else None, reason=reason)

    def approval():
        arm = known['arm'] = read_approval(root/day, at)
        if not arm:
            return False, '사용자의 유효한 당일 실행 승인이 없습니다.'
        if (datetime.fromisoformat(arm['at']) > at or arm['date'] != day or arm['ticker'] != ticker
                or arm['cash'] + arm['qty']*arm['price'] != arm['capitalCap']):
            return False, '승인 시각, 종목 또는 승인 금액 확인에 실패했습니다.'
        return True, '사용자의 당일 실행 승인이 있습니다.'

    def readiness():
        if not known.get('arm'):
            return None, '승인한 운용 방식이 없어 정상 운용 기록을 확인할 수 없습니다.'
        ready = system_ready(at, root, known['arm']['policy'])
        return ready, {True: '승인한 운용 방식에 필요한 시스템 시험을 통과했습니다.',
                       False: '필수 시스템 시험을 통과하지 못했습니다.',
                       None: '연습 운용, 알림 수신 또는 실전 시험 증거가 부족합니다.'}[ready]

    check('approval', approval)
    check('system_ready', readiness)

    def session():
        previous, today, _ = h.calendar_info(at)
        known['previous'] = previous
        if not today:
            return False, '오늘은 휴장일입니다.'
        if today['date'] != day or not previous < day:
            raise ValueError('session dates')
        known['session'] = today
        if closed_today(at):
            return False, '증권사의 개장일 안내에 따르면 오늘은 거래소가 쉬는 날입니다.'
        opened, closed = (datetime.strptime(today[k], '%H:%M') for k in ('open','close'))
        end = today.get('continuousEnd')
        if closed-opened != timedelta(minutes=390) and not end:
            return None, '특별 개장일의 연속매매 시간이 확인되지 않았습니다.'
        if end and datetime.strptime(end, '%H:%M') != closed-timedelta(minutes=10):
            return False, '실행기가 지원하지 않는 마감 구간입니다.'
        if opened >= closed-timedelta(minutes=10):
            return False, '거래 시간 확인에 실패했습니다.'
        return True, f"오늘 거래 시간은 {today['open']}~{today['close']}입니다."

    def events():
        dates = no_buy_days(ticker)
        if ticker != OCI:
            own = reviewed(ticker)
            if not own or not max(own['from'], EVENTS_REVIEWED[0]) <= day <= min(own['through'], EVENTS_REVIEWED[1]):
                return None, '이 종목의 배당락일과 행사 일정을 아직 확인하지 않았습니다.'
        if day in dates:
            arm = known.get('arm')
            # The executor of this version adds the later days to those of the approval by itself.
            if (arm and arm['qty'] > 0 and arm['policy'] in ('r4', 'r5', 'r6', 'r7', 'a1', 'r10')
                    and (day in arm['noBuyDates'] or day in later_days(ticker))):
                return True, dates[day]+' 보유분 관리만 허용합니다.'
            return False, dates[day]+' 신규 매수를 중지합니다.'
        if not EVENTS_REVIEWED[0] <= day <= EVENTS_REVIEWED[1]:
            return None, '이 날짜의 배당락과 행사 일정을 아직 확인하지 않았습니다.'
        return True, '확인한 일정에서 오늘은 새 매수를 쉬는 날이 아닙니다.'

    def daily_bar():
        if 'session' not in known:
            return None, '거래일을 확인하지 못해 전일 시세를 검사하지 않았습니다.'
        bar = h.quality(ticker, known['previous'], at, known['session'])
        if bar['state'] != 'ok':
            return False, '전일 일봉이 없거나 마감 확인, 최신 동기화를 통과하지 못했습니다.'
        if bar['values']['day'] != known['previous'] or need(bar['values']['price'], (float, int)) <= 0:
            raise ValueError('bar')
        known['anchor'] = anchor(known['previous'], at, ticker)
        return True, '전일 일봉과 매수 기준가를 내는 전일 분봉이 모두 정상입니다.'

    check('session', session)
    check('events', events)
    check('daily_bar', daily_bar)

    def fixed_places():
        """Shares of A1 and R10 are added to by their own rules, without anything of this morning."""
        from tools.swing_live_h1 import holding     # the core of H1 alone is added to by the first buy, which needs them
        return bool((known.get('arm') or {}).get('qty')) and holding(root, lambda: at)

    def preopen():
        ok, reason = preopen_data(day) if ticker == OCI else packet_data(ticker, day, at)
        return (ok, reason) if ok or not fixed_places() else (True, reason+' 이미 산 주식의 추가 매수에는 쓰지 않는 자료입니다.')

    def plan():
        ok, reason = ai_decision(day, at, known.get('anchor'), (known.get('arm') or {}).get('policy'), ticker)
        if ok is None and known.get('anchor') is not None and fixed_places():       # there is none. A doubtful one is False.
            from tools.swing_live_a1 import warned
            return True, reason+(' 웹 검색 AI의 답이 사지 말라는 것이거나 읽을 수 없어 이미 산 주식의 추가 매수도 쉽니다.' if warned(
                SimpleNamespace(ticker=ticker), at) else ' 이미 산 주식의 추가 매수는 그 방식의 규칙대로 계속합니다.')
        return ok, reason

    check('preopen_data', preopen)
    check('ai_decision', plan)

    def login():
        if 'session' not in known:
            return None, '거래일이 아니거나 확인되지 않아 증권사에 접속하지 않았습니다.'
        broker = connect()
        if broker is None:
            if ticker != OCI:
                return None, NO_LOGIN
            raise ValueError('broker')
        known['broker'] = broker
        return True, '한투 로그인이 정상입니다.'

    def asked(fn):
        return lambda: fn(known['broker']) if 'broker' in known else (None, NO_LOGIN)

    def stock(broker):
        if need(broker.restricted(), bool):
            return False, f"{'OCI가' if ticker == OCI else label(ticker)+' 종목이'} 거래정지, 관리종목 또는 투자경고 대상입니다."
        return True, f"{'OCI에' if ticker == OCI else label(ticker)+' 종목에'} 거래정지나 투자경고가 없습니다."

    def balance(broker):
        qty, average = broker.holding()
        if need(qty, int) < 0 or qty and not need(average, (int, float)) > 0:
            raise ValueError('holding')
        arm = known.get('arm')
        if arm and (arm['qty'] != qty or not need(broker.matches(root, arm), bool)):
            return False, '당일 승인과 계좌 또는 보유 수량이 다릅니다.'
        known['holding'] = qty, average
        return True, '계좌 잔고를 조회했습니다.'

    def cash(broker):
        money = known['money'] = broker.money()
        funds = [need(money[k], int) for k in ('cash', 'nextCash', 'settlement', 'noMargin', 'available')]
        usable = min(funds)
        if usable < 0 or need(money['price'], int) <= 0 or need(money['maxQty'], int) < 0:
            raise ValueError('money')
        if not settlement_matches(money):
            return False, '증권사의 계좌 평가와 정산 내역이 일치하지 않습니다.'
        # The daily cap is frozen at approval. The executor also limits each buy to current funds.
        if usable and money['maxQty'] and usable >= money['price']:
            if known.get('arm') and usable < known['arm']['cash']:
                return True, '주문 가능 금액이 줄어 매수 시 현재 가능 범위로 제한합니다.'
            return True, '예수금, 익일·정산 예수금, 미수 없는 매수 가능 금액을 모두 확인했습니다.'
        if 'holding' not in known:
            return None, '주문 가능 여부와 보유 수량을 확인하지 못했습니다.'
        if known['holding'][0]:
            return True, '보유분 관리만 할 수 있습니다.'
        return False, '미수 없이 매수하기에 주문 가능 금액이 부족합니다.'

    def debt():
        if 'money' not in known:
            return None, '금액을 조회하지 못해 융자와 미수를 확인하지 못했습니다.'
        liabilities = [need(known['money'][k], int) for k in ('loans', 'credit', 'unpaid', 'cmaLoan')]
        if min(liabilities) < 0:
            raise ValueError('debt')
        if any(liabilities):
            return False, '계좌에 융자, 신용 또는 미수가 있습니다.'
        return True, '융자, 신용, 미수가 없습니다.'

    def orders(broker):
        count = need(broker.open_orders(day), int)
        if count < 0:
            raise ValueError('orders')
        known['orders'] = count
        return True, '미체결 주문을 조회했습니다.'

    def compare():
        if not {'holding', 'orders'} <= known.keys():
            return None, '증권사 잔고나 미체결을 조회하지 못해 비교하지 못했습니다.'
        warnings = []
        record = last_live(root, day, warnings=warnings)
        ok, reason = reconcile(known['holding'], known['orders'], record, day, ticker)
        return ok, ' '.join([reason, *warnings])

    def losses():
        record = last_live(root, day)
        # A day that the exchange closed after all saw no price, so its result is unknown. The corrected calendar no
        # longer has it, and the record before it stands.
        if (record and record['pnl']['total'] is None and record['limits']['hit'] is None
                and known.get('previous', day) < record['date'] < day):
            record = last_live(root, known['previous'])
        return loss_limit(record, day, known.get('arm'))

    def alerts():
        problem = alert.channel()
        if problem:
            return False, problem
        arrived = alert.tested(alert.load(), at)
        return arrived, {True: '오늘 알림 시험이 전송됐습니다.', False: '오늘 알림 전송에 실패했습니다.',
                         None: '오늘 알림 시험 기록이 없습니다.'}[arrived]

    check('broker_login', login)
    check('stock', asked(stock))
    check('broker_balance', asked(balance))
    check('broker_cash', asked(cash))
    check('broker_debt', debt)
    check('broker_orders', asked(orders))
    check('reconcile', compare)
    check('loss_limit', losses)
    check('kill_switch', lambda: kill_switch(root, day))
    check('alert', alerts)
    check('sleep', pc_sleep)
    check('disk', lambda: disk(root))
    # The broker login can take a minute. A sync made meanwhile must not look like one from the future.
    check('clock', lambda: clock(at+timedelta(seconds=time.monotonic()-started)))
    return [rows[key] for key in IDS]


def report(at, checks):
    go = [c['id'] for c in checks] == list(IDS) and all(
        set(c) == {'id', 'ok', 'reason'} and c['ok'] is True and isinstance(c['reason'], str) and c['reason'].strip()
        for c in checks)
    return dict(version=1, date=at.date().isoformat(), at=at.isoformat(),
                decision='GO' if go else 'NO_GO', checks=checks)


def decision(at, root=None):
    """Read today's saved decision of the stock whose folder this is. Anything but a complete GO written today is NO_GO."""
    day = at.date().isoformat()
    try:
        folder = (root or alert.LIVE)/day
        path = folder/'preflight.json'
        info = path.lstat()
        if not stat.S_ISREG(info.st_mode) or info.st_uid != os.getuid() or info.st_mode & 0o077:
            return 'NO_GO'
        data = alert.read(path)
        written = datetime.fromisoformat(data['at'])
        if (written.tzinfo and type(data['version']) is int and data['version'] == 1 and data['date'] == day == written.astimezone(h.KST).date().isoformat()
                and written <= at and data == report(written, data['checks']) and data['decision'] == 'GO'):
            arm = read_approval(folder, at)
            if (arm and datetime.fromisoformat(arm['at']) <= written and alert.channel() is None
                    and alert.tested(alert.load(), at) is True):
                return 'GO'
    except (OSError, ValueError, KeyError, TypeError, AttributeError, ImportError):
        pass
    return 'NO_GO'


def saved_check(root, at, work):
    root.mkdir(mode=0o700, parents=True, exist_ok=True)
    path = root/at.date().isoformat()/'preflight.json'
    with (root/'preflight.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        # Replace any earlier GO first. An interrupted run then leaves NO_GO behind.
        save(path, report(at, [dict(id=key, ok=None, reason='점검이 끝나지 않았습니다.') for key in IDS]))
        result = report(at, work())
        save(path, result)
    return result


def run(at, connect=KisReader, sender=None):
    """The check of OCI."""
    def work():
        if alert.channel() is None and date_is_open(at):
            alert.test(at, sender)
        return evaluate(at, connect, alert.LIVE)
    return saved_check(alert.LIVE, at, work)


def run_other(ticker, at, reader, shared):
    """The check of another live stock with the login and the finished rows of the last check of OCI.

    `reader` is None when that login failed. Nobody logs in a second time.
    """
    from tools.swing_live_symbols import config
    root = config(ticker, alert.LIVE).root
    return saved_check(root, at, lambda: evaluate(at, lambda: reader and reader.other(ticker), root, ticker, shared))


def date_is_open(at):
    try:
        return bool(h.calendar_info(at)[1])
    except Exception:
        return False


def main():
    argparse.ArgumentParser(description=__doc__.splitlines()[0]).parse_args()
    os.umask(0o077)
    at = datetime.now(h.KST)
    result = run(at)
    print(result['date'], result['decision'])
    for c in result['checks']:
        if c['ok'] is not True:
            print('-', c['id'], '실패' if c['ok'] is False else '모름', alert.clean(c['reason']))
    alert.check(datetime.now(h.KST))


if __name__ == '__main__':
    main()
