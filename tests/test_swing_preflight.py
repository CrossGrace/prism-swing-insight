"""Synthetic daily gate. No approval files, private settings, network or real client."""
from datetime import datetime, timedelta
from types import SimpleNamespace
from urllib.request import Request

import pytest

from tools import swing_preflight as p
from tools.swing_preflight import alert, h, save

AT = datetime.fromisoformat('2026-12-23T08:55:00+09:00')
DAY = AT.date().isoformat()
CLOCK = p.clock


class Broker:
    def __init__(self):
        self.qty = 0
        self.blocked = False
        self.orders = 0
        self.funds = dict(cash=12000, nextCash=11000, settlement=10500, noMargin=10000, available=12000,
                          maxQty=100, loans=0, credit=0, unpaid=0, cmaLoan=0, price=100,
                          total=12000, net=10500, equity=10500, stock=0,
                          settlementProof=dict(cash=12000, nextCash=11000, settlement=10500, stock=0))

    def restricted(self):
        return self.blocked

    def holding(self):
        return self.qty, 100 if self.qty else None

    def matches(self, *args):
        return True

    def money(self):
        return self.funds

    def open_orders(self, day):
        return self.orders


@pytest.fixture()
def case(tmp_path, monkeypatch):
    monkeypatch.setattr(alert, 'LIVE', tmp_path/'live')
    monkeypatch.setattr(alert, 'HOME', tmp_path/'alerts')
    monkeypatch.setattr(alert, 'channel', lambda: None)
    monkeypatch.setattr(h, 'PAPER', tmp_path/'paper')
    monkeypatch.setattr(h, 'calendar_info', lambda at: ('2026-12-22', dict(date=DAY, open='09:00', close='15:30'), None))
    monkeypatch.setattr(h, 'quality', lambda *args: h.result(day='2026-12-22', price=100))
    monkeypatch.setattr(p, 'anchor', lambda *args: 100)
    monkeypatch.setattr(p.observation, 'plan', lambda *args: dict(state='OK'))
    for attr in ('disk', 'clock', 'pc_sleep'):
        monkeypatch.setattr(p, attr, lambda *args: (True, '정상입니다.'))
    for name, status in [('collect', 'COLLECTED'), ('verify', 'VERIFIED')]:
        save(h.PAPER/'status'/DAY/(name+'.json'), dict(date=DAY, status=status, records={'global': 'a'}))
    save(h.PAPER/'sessions'/DAY/'plan.json', dict(date=DAY, priorClose=100, records={'global': 'a'}))
    state = SimpleNamespace(broker=Broker(), ready=True, sent=[],
                            arm=dict(version=1, date=DAY, at=(AT-timedelta(minutes=1)).isoformat(),
                                     policy='r4', qty=0, price=100, capitalCap=10000, cash=10000,
                                     ticker=h.OCI, reapproved=False, noBuyDates=list(p.CALENDAR['noBuyDates'])))
    monkeypatch.setattr(p, 'read_approval', lambda *args: state.arm)
    monkeypatch.setattr(p, 'system_ready', lambda *args: state.ready)
    state.run = lambda: p.run(AT, lambda: state.broker, lambda msg: not state.sent.append(msg))
    return state


def row(doc, key):
    return next(c for c in doc['checks'] if c['id'] == key)


def test_complete_day_and_replacement(case):
    doc = case.run()
    assert doc['decision'] == p.decision(AT) == 'GO'
    assert set(doc) == {'version', 'date', 'at', 'checks', 'decision'}
    assert len(case.sent) == 1
    assert p.decision(AT+timedelta(days=1)) == 'NO_GO'
    assert p.decision(AT-timedelta(seconds=1)) == 'NO_GO'
    case.arm['at'] = (AT+timedelta(seconds=2)).isoformat()
    assert p.decision(AT+timedelta(seconds=4)) == 'NO_GO'
    assert '10000' not in str(doc)+str(case.sent)
    assert not list(alert.LIVE.rglob('arm.json'))


@pytest.mark.parametrize('key', p.IDS)
@pytest.mark.parametrize('value', [None, False])
def test_each_gate_fails_closed(key, value, case):
    doc = case.run()
    row(doc, key)['ok'] = value
    assert p.report(AT, doc['checks'])['decision'] == 'NO_GO'
    save(alert.LIVE/DAY/'preflight.json', doc)
    assert p.decision(AT) == 'NO_GO'


def test_interrupted_refresh_invalidates_go(case, monkeypatch):
    assert case.run()['decision'] == 'GO'

    def fail(*args):
        raise KeyboardInterrupt

    monkeypatch.setattr(p, 'evaluate', fail)
    with pytest.raises(KeyboardInterrupt):
        case.run()
    assert p.decision(AT) == 'NO_GO'
    assert alert.read(alert.LIVE/DAY/'preflight.json')['decision'] == 'NO_GO'


@pytest.mark.parametrize('key', ['cash','settlement','nextCash','noMargin','available','price','loans','credit','unpaid','cmaLoan'])
def test_unknown_finances(case, key):
    case.broker.funds[key] = None
    doc = case.run()
    assert doc['decision'] == 'NO_GO'
    assert any(c['ok'] is None for c in doc['checks'])


@pytest.mark.parametrize('key', ['loans','credit','unpaid','cmaLoan'])
def test_debt_blocks_and_values_stay_private(case, key):
    case.broker.funds[key] = 12345678
    doc = case.run()
    assert row(doc, 'broker_debt')['ok'] is False and doc['decision'] == 'NO_GO'
    assert '12345678' not in str(doc)+str(case.sent)


def test_cap_and_system_gate(case):
    case.arm['capitalCap'] += 1
    assert case.run()['decision'] == 'NO_GO'
    case.arm['capitalCap'] -= 1
    case.broker.funds.update(settlement=7500, equity=7500, net=7500)
    case.broker.funds['settlementProof']['settlement'] = 7500
    assert case.run()['decision'] == 'GO'
    case.broker.funds['settlement'] = 0
    assert case.run()['decision'] == 'NO_GO'
    case.broker.funds = Broker().funds
    for value in (False, None):
        case.ready = value
        assert row(case.run(), 'system_ready')['ok'] is value
    case.arm = None
    assert case.run()['decision'] == 'NO_GO'


def test_missing_or_failed_inputs(case, monkeypatch):
    case.broker.blocked = True
    case.broker.orders = 1
    monkeypatch.setattr(h, 'quality', lambda *args: h.result('warn', 'incomplete'))
    monkeypatch.setattr(p.observation, 'plan', lambda *args: dict(state='UNVERIFIED'))
    save(h.PAPER/'status'/DAY/'verify.json', dict(date=DAY, status='PARTIAL'))
    doc = case.run()
    assert all(row(doc, k)['ok'] is False for k in ('stock','reconcile','daily_bar','ai_decision','preopen_data'))
    save(h.PAPER/'status'/DAY/'collect.json', dict(date='2026-12-22', status='COLLECTED'))
    assert row(case.run(), 'preopen_data')['ok'] is None
    case.broker = None
    assert row(case.run(), 'broker_login')['ok'] is None


def test_limit_and_kill(case):
    live = dict(version=1, date=DAY, ticker=h.OCI, mode='LIVE', armed=True, position=None, openOrders=[],
                limits=dict(totalLoss=1000, dayLoss=500, hit=None), pnl=dict(day=-500,total=-500), halt=None)
    save(alert.LIVE/DAY/'status.json', live)
    (alert.LIVE/'KILL').touch()
    doc = case.run()
    assert row(doc, 'loss_limit')['ok'] is False
    assert row(doc, 'kill_switch')['ok'] is False
    live['pnl'].update(day=0, total=-1000)
    save(alert.LIVE/DAY/'status.json', live)
    assert row(case.run(), 'loss_limit')['ok'] is False


def test_calendar_and_event_dates(case, monkeypatch):
    monkeypatch.setitem(p.CALENDAR, 'noBuyDates', {'2026-12-29': '배당락일입니다.', '2026-12-30': '연말입니다.'})
    monkeypatch.setattr(h, 'calendar_info', lambda at: ('2026-12-22', None, None))
    assert row(case.run(), 'session')['ok'] is False
    for date, reason in {'2026-12-29': '배당락일', '2026-12-30': '연말'}.items():
        rows = p.evaluate(datetime.fromisoformat(date+'T08:55:00+09:00'), Broker, alert.LIVE)
        event = row(dict(checks=rows), 'events')
        assert event['ok'] is False and reason in event['reason'] and '신규 매수를 중지' in event['reason']


def test_alert_failure_or_missing_configuration(case, monkeypatch):
    doc = p.run(AT, Broker, lambda text: False)
    assert row(doc, 'alert')['ok'] is False and doc['decision'] == 'NO_GO'
    monkeypatch.setattr(alert, 'channel', lambda: '꺼져 있습니다.')
    assert case.run()['decision'] == 'NO_GO'


def test_transport_refuses_writes_and_incomplete_pages():
    opener = SimpleNamespace(open=lambda *args, **kwargs: SimpleNamespace(headers={'tr_cont':'M'}, close=lambda: None))
    send = p.KisReader.read_only(opener)
    with pytest.raises(PermissionError):
        send(Request('https://fake.invalid/', method='POST'), 1)
    with pytest.raises(ValueError):
        send(Request(h.BASE_URL+'/uapi/domestic-stock/v1/trading/inquire-balance'), 1)


def test_sleep_and_wsl_keepalive(monkeypatch):
    def settings(guid):
        return guid+' '+'0x00000000 '*5
    monkeypatch.setattr(p, 'command', lambda *args: SimpleNamespace(returncode=1))
    text = settings(p.STANDBY)+settings(p.HIBERNATE)
    for result, expected in [('True',True), ('False',False), ('',None)]:
        monkeypatch.setattr(p,'output', lambda program,*args: text if program.endswith('powercfg.exe') else result)
        assert p.pc_sleep()[0] is expected
    text = text.replace('0x00000000 '*5,'0x00000000 '*3+'0x00000030 0x00000000 ')
    assert p.pc_sleep()[0] is False


def test_a_windows_program_that_could_not_start_is_asked_once_more(monkeypatch):
    """12/25: under load WSL waited ten seconds, printed its own error and ended with 1, which `reg` uses for "not found"."""
    asked = []
    broken = SimpleNamespace(returncode=1, stdout=b'', stderr=b'<3>WSL (3687703 - ) ERROR: UtilAcceptVsock:281: accept4 failed 110\n')
    late = p.subprocess.TimeoutExpired('reg', 10)

    def run(argv, **options):
        asked.append(argv[0])
        found = answers.pop(0)
        if isinstance(found, Exception):
            raise found
        return found
    monkeypatch.setattr(p.subprocess, 'run', run)
    good = SimpleNamespace(returncode=1, stdout=b'', stderr=b'ERROR: The system was unable to find the specified registry key.')
    for first in (broken, late):
        answers = [first, good]
        assert p.command(p.WINDOWS+'reg.exe', 'query') is good and not answers
    for answers in ([broken, broken], [late, broken]):
        with pytest.raises(ValueError):
            p.command(p.WINDOWS+'reg.exe', 'query')
    answers = [broken, late]
    with pytest.raises(p.subprocess.TimeoutExpired):
        p.command(p.WINDOWS+'reg.exe', 'query')
    asked.clear()
    answers = [late, good]
    with pytest.raises(p.subprocess.TimeoutExpired):      # a program of this system is asked once, as before
        p.command('timedatectl', 'timesync-status')
    assert asked == ['timedatectl']


@pytest.mark.parametrize('elapsed, synced, expected', [
    (72, '08:56:10', True), (72, '08:55:40', True), (72, '08:56:30', None), (0, '08:56:10', None), (72, '08:10:00', None)])
def test_a_sync_during_a_slow_check_is_recent_not_missing(case, monkeypatch, elapsed, synced, expected):
    """12/24: the login took 72 seconds, the clock was synced meanwhile and the check called it missing."""
    monkeypatch.setattr(p, 'clock', CLOCK)
    monkeypatch.setattr(p, 'output', lambda *args: f'Offset: +616ms DestinationTimestamp=Wed 2026-12-23 {synced} KST')
    ticks = iter([100])
    monkeypatch.setattr(p, 'time', SimpleNamespace(monotonic=lambda: next(ticks, 100+elapsed)), raising=False)
    doc = case.run()
    assert row(doc, 'clock')['ok'] is expected
    assert doc['decision'] == ('GO' if expected else 'NO_GO')


def test_clock_and_disk_limits(monkeypatch, tmp_path):
    for offset, expected in [('100ms',True), ('-2.3s',False)]:
        monkeypatch.setattr(p, 'output', lambda *args: f'Offset: {offset} DestinationTimestamp=Wed 2026-12-23 08:50:00 KST')
        assert p.clock(AT)[0] is expected
        assert p.clock(AT+timedelta(hours=1))[0] is None
    monkeypatch.setattr(p, 'output', lambda *args: r'BasePath REG_SZ C:\example')
    monkeypatch.setattr(p.os.path, 'ismount', lambda path: True)
    monkeypatch.setattr(p.shutil, 'disk_usage', lambda path: SimpleNamespace(free=(3 if path=='/mnt/c' else 50)*2**30))
    assert p.disk(tmp_path)[0] is False


def test_pending_or_previous_status_cannot_override_mismatches(case):
    case.broker.qty = 2
    case.arm.update(qty=2, capitalCap=10200)
    assert row(case.run(), 'reconcile')['ok'] is False
    yesterday = '2026-12-22'
    previous = dict(version=1, date=yesterday, ticker=h.OCI, mode='LIVE', armed=True, position=dict(qty=2,avg=100),
                    openOrders=[], pnl=dict(total=-500), limits=dict(totalLoss=1000, hit='DAY'))
    save(alert.LIVE/yesterday/'status.json', previous)
    assert case.run()['decision'] == 'GO'
    previous['openOrders'] = [dict(state='unknown')]
    save(alert.LIVE/yesterday/'status.json', previous)
    assert case.run()['decision'] == 'NO_GO'
    previous['openOrders'] = []
    previous['limits']['hit'] = 'TOTAL'
    save(alert.LIVE/yesterday/'status.json', previous)
    assert case.run()['decision'] == 'NO_GO'
    case.arm.update(reapproved=True)
    assert case.run()['decision'] == 'GO'


def test_cash_decrease_does_not_prevent_managing_held_shares(case):
    case.arm.update(qty=2, capitalCap=10200)
    case.broker.qty = 2
    case.broker.funds.update(available=0, maxQty=0, stock=200, total=12200, equity=10700, net=10700)
    case.broker.funds['settlementProof']['stock'] = 200
    day = '2026-12-22'
    save(alert.LIVE/day/'status.json', dict(version=1, date=day, ticker=h.OCI, mode='LIVE', armed=True,
         position=dict(qty=2,avg=100), openOrders=[], pnl=dict(total=0), limits=dict(totalLoss=1000, hit=None)))
    doc = case.run()
    assert doc['decision'] == 'GO' and '보유분 관리' in row(doc, 'broker_cash')['reason']
    case.broker.funds['available'] = None
    assert case.run()['decision'] == 'NO_GO'


@pytest.mark.parametrize('field', ['stock', 'total', 'cash', 'nextCash', 'settlement', 'equity', 'net'])
def test_settlement_requires_all_independent_totals(case, field):
    funds = case.broker.funds
    funds['settledDifference'] = True
    funds[field] += 1
    assert row(case.run(), 'broker_cash')['ok'] is False


@pytest.mark.parametrize('proof', [None, {}, True, dict(cash=12000, nextCash=11000, settlement=10500, stock=False)])
def test_missing_or_invalid_proof_never_allows_spending(case, proof):
    case.broker.funds.update(settledDifference=True, settlementProof=proof)
    assert row(case.run(), 'broker_cash')['ok'] is False


def test_delayed_session_must_have_verified_phase(case, monkeypatch):
    session = dict(date=DAY, open='10:00', close='15:30')
    monkeypatch.setattr(h, 'calendar_info', lambda at: ('2026-12-22', session, None))
    assert row(case.run(), 'session')['ok'] is None
    session['continuousEnd'] = '15:20'
    assert row(case.run(), 'session')['ok'] is True


def test_partial_macro_requires_verified_company_and_named_gaps(case):
    data = dict(date=DAY, status='PARTIAL', records={'KR.010060':'id'}, inputs=dict(today=6),
                missing=['GLOBAL/domestic'])
    path = h.PAPER/'status'/DAY/'verify.json'
    save(path, data)
    assert p.preopen_data(DAY)[0] is True
    for change in [dict(records={}),dict(missing=['KR.010060/company']),dict(inputs=dict(today=5)),
                   dict(inputs=dict(today=6, issue='invalid')),dict(missing=None)]:
        save(path, dict(data, **change))
        assert p.preopen_data(DAY)[0] is False


@pytest.mark.parametrize('verify,lost,allowed', [('PARTIAL', ['GLOBAL/domestic'], True), ('PARTIAL', ['GLOBAL/events'], False),
                                                 ('VERIFIED', ['GLOBAL/domestic'], False)])
def test_a_partial_collection_is_decided_like_the_failed_one_before(case, verify, lost, allowed):
    folder = h.PAPER/'status'/DAY
    save(folder/'verify.json', dict(date=DAY, status=verify, records={'KR.010060':'id'}, inputs=dict(today=6),
                                    missing=['GLOBAL/domestic']))
    answers = []
    for status in ('FAILED', 'PARTIAL'):
        save(folder/'collect.json', dict(date=DAY, status=status, missing=lost))
        answers.append(p.preopen_data(DAY))
    assert answers[0] == answers[1] and answers[0][0] is allowed


@pytest.mark.parametrize('book', ['DRY_RUN', 'LIVE', 'mixed', 'missing'])
def test_practice_halt_is_warning_only_with_exclusive_ledger(case, book):
    from tools.swing_live_ledger import Ledger
    yesterday = '2026-12-22'
    folder = alert.LIVE/yesterday
    save(folder/'status.json', dict(version=1, date=yesterday, ticker=h.OCI, mode='HALTED',
                                    policy='r4', armed=False))
    for source in ('DRY_RUN', 'LIVE'):
        if book in (source, 'mixed'):
            Ledger(folder, source+'/r4', lambda: AT-timedelta(days=1)).log('halt', reason='MISMATCH')
    doc = case.run()
    if book == 'DRY_RUN':
        assert doc['decision'] == 'GO'
        assert '연습' in row(doc, 'reconcile')['reason']
        earlier = '2026-12-21'
        save(alert.LIVE/earlier/'status.json', dict(version=1, date=earlier, ticker=h.OCI,
                                                   mode='HALTED', armed=False, policy='r4'))
        assert case.run()['decision'] == 'NO_GO'
    else:
        assert doc['decision'] == 'NO_GO'


@pytest.mark.parametrize('mode', ['LIVE', 'DRY_RUN', 'HALTED'])
def test_unreviewed_live_halt_blocks_even_with_stale_status(case, mode):
    from tools.swing_live_ledger import Ledger
    yesterday = '2026-12-22'
    folder = alert.LIVE/yesterday
    save(folder/'status.json', dict(version=1, date=yesterday, ticker=h.OCI, mode=mode,
                                    policy='r4', armed=True, position=None, openOrders=[],
                                    limits=dict(hit=None, totalLoss=1000), pnl=dict(total=0)))
    Ledger(folder, 'LIVE/r4', lambda: AT-timedelta(days=1)).log('halt', reason='MISMATCH')
    assert case.run()['decision'] == 'NO_GO'


@pytest.mark.parametrize('policy,reviewed,expected', [
    ('one-share-test', False, 'NO_GO'), ('one-share-test', True, 'GO'),
    ('r4', False, 'NO_GO'), ('r4', True, 'GO'),
])
def test_older_halt_requires_review_in_same_book(case, policy, reviewed, expected):
    from tools.swing_live_ledger import Ledger
    for age in (2, 1):
        stamp = AT-timedelta(days=age)
        day = stamp.date().isoformat()
        folder = alert.LIVE/day
        source = policy if age == 2 else 'r4'
        save(folder/'status.json', dict(version=1, date=day, ticker=h.OCI, policy=source,
                                        mode='HALTED' if age == 2 else 'LIVE', armed=False,
                                        position=None, openOrders=[], limits=dict(hit=None, totalLoss=1000),
                                        pnl=dict(total=0)))
        ledger = Ledger(folder, 'LIVE/'+source, lambda: stamp)
        if age == 2:
            ledger.log('halt', reason='MISMATCH')
            if reviewed and policy != 'r4':
                ledger.log('reviewed', halt=ledger.state.halt, qty=0)
        else:
            if reviewed or policy != 'r4':
                ledger.log('session', carryHalt='MISMATCH', position=None, cash=0, realized=0)
                ledger.log('reviewed', halt=ledger.state.halt, qty=0)
            ledger.log('session_end')
    assert case.run()['decision'] == expected


@pytest.mark.parametrize('later,finished,expected', [
    ('DRY_RUN', True, 'GO'), ('LIVE', True, 'GO'), ('DRY_RUN', False, 'NO_GO'), ('LIVE', False, 'NO_GO')])
def test_finished_one_share_test_does_not_block_later_books(case, later, finished, expected):
    from tools.swing_live_ledger import Ledger
    stamp = AT-timedelta(days=1)
    day = stamp.date().isoformat()
    folder = alert.LIVE/day
    test = Ledger(folder, 'LIVE/one-share-test', lambda: stamp)
    test.log('session', date=day, position=None, cash=1000, realized=0, fee=0, tax=0)
    for n, side in enumerate(('buy', 'sell') if finished else ('buy',), 1):
        test.log('intent', id=f'{side}-{n}', side=side, stage=1, limit=100, qty=1, reason=None, plan=1)
        test.log('accepted', id=f'{side}-{n}')
        test.log('fill', id=f'{side}-{n}', filled=1, amount=100)
        test.log('reconcile', ok=True, problems=[])
    Ledger(folder, later+'/r4', lambda: stamp).log('session_end')
    save(folder/'status.json', dict(version=1, date=day, ticker=h.OCI, policy='r4', mode=later, armed=later == 'LIVE',
                                    position=None, openOrders=[], limits=dict(hit=None, totalLoss=1000),
                                    pnl=dict(total=0)))
    assert case.run()['decision'] == expected
