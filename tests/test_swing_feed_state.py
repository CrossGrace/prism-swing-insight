from datetime import datetime, timedelta
import json
import os
import signal
import subprocess
import sys
import time

import pytest

from tests.fixtures.swing_feed.frames import COLUMNS, encrypted, frame
from tools import swing_feed_protocol as p, swing_feed_state as s

OCI, SAMSUNG = '010060', '005930'


def at(clock='10:00:05', day='2026-12-23'):
    return datetime.fromisoformat(f'{day}T{clock}+09:00')


def feed(*codes, previous=None, now=None):
    value = s.Feed(codes or (OCI,), now or at('08:00:00'), previous)
    value.connect(now or at('08:00:01'))
    return value


def send(target, raw, now=None):
    now = now or at()
    target.heard = now
    try:
        tr, rows = p.records(raw)
    except p.Malformed as exc:
        return target.malformed(exc.tr, now)
    for row in rows:
        target.apply(tr, row, now)


def oci(target, now=None):
    return target.snapshot(now or at())['symbols'][OCI]


def test_positions_match_the_official_columns():
    names = {
        p.PRICE: dict(key='MKSC_SHRN_ISCD', time='STCK_CNTG_HOUR', price='STCK_PRPR', sign='PRDY_VRSS_SIGN',
                      rate='PRDY_CTRT', ask='ASKP1', bid='BIDP1', volume='ACML_VOL', date='BSOP_DATE',
                      halted='TRHT_YN', askQty='ASKP_RSQN1', bidQty='BIDP_RSQN1'),
        p.BOOK: dict(key='MKSC_SHRN_ISCD', time='BSOP_HOUR', phase='HOUR_CLS_CODE', ask='ASKP1', bid='BIDP1',
                     askQty='ASKP_RSQN1', bidQty='BIDP_RSQN1', expected='ANTC_CNPR', expectedQty='ANTC_CNQN'),
        p.PROGRAM: dict(key='MKSC_SHRN_ISCD', time='STCK_CNTG_HOUR', sellQty='SELN_CNQN',
                        sellAmount='SELN_TR_PBMN', buyQty='SHNU_CNQN', buyAmount='SHNU_TR_PBMN',
                        netQty='NTBY_CNQN', netAmount='NTBY_TR_PBMN'),
        p.STATUS: dict(key='MKSC_SHRN_ISCD', halted='TRHT_YN', operation='MKOP_CLS_CODE', vi='VI_CLS_CODE'),
        p.INDEX: dict(key='BSTP_CLS_CODE', time='BSOP_HOUR', value='PRPR_NMIX', sign='PRDY_VRSS_SIGN',
                      volume='ACML_VOL', rate='PRDY_CTRT'),
        p.NOTICE: dict(key='STCK_SHRN_ISCD', filled='CNTG_YN'),
    }
    for tr, (least, places) in p.LAYOUT.items():
        assert {name: COLUMNS[tr][place] for name, place in places.items()} == names[tr]
        assert max(places.values()) < least <= len(COLUMNS[tr])


def test_contract_shape_and_unknown_is_null():
    target = s.Feed([OCI], at('08:00:00'))
    first = target.snapshot(at())
    assert first == dict(version=1, at='2026-12-23T10:00:05.000+09:00', connected=False, gaps=[],
                         index={'KOSPI': None}, symbols={OCI: dict.fromkeys(
                             ('price', 'changePct', 'volume', 'tradeAt', 'receivedAt', 'bid1', 'ask1',
                              'bidQty1', 'askQty1', 'program', 'auction', 'bookAt', 'vi', 'halted'))})
    target.connect(at('08:00:01'))
    for tr in ('H0STCNT0', 'H0STASP0', 'H0STPGM0', 'H0STMKO0', 'H0UPCNT0'):
        send(target, frame(tr))
    full = target.snapshot(at())
    assert full['symbols'][OCI] == dict(
        price=164300, changePct=-10.02, volume=1000, tradeAt='2026-12-23T10:00:00+09:00',
        bookAt='2026-12-23T10:00:05.000+09:00',
        receivedAt='2026-12-23T10:00:05.000+09:00', bid1=164200, ask1=164500, bidQty1=44, askQty1=33,
        program=dict(netQty=-200, netAmount=-32860000, at='2026-12-23T10:00:02+09:00'),
        auction=dict(phase='0', price=None, qty=None), vi=False, halted=False)
    assert full['index'] == {'KOSPI': dict(value=4012.34, changePct=0.51, at='2026-12-23T10:00:03+09:00')}
    assert not target.dropped


def test_duplicate_and_late_trades_never_move_back():
    target = feed()
    send(target, frame('H0STCNT0', dict(STCK_CNTG_HOUR='100003', STCK_PRPR='164000', ACML_VOL='1200')))
    before = oci(target)
    for late in (dict(STCK_CNTG_HOUR='100003', STCK_PRPR='1', ACML_VOL='1200'),   # the same trade again
                 dict(STCK_CNTG_HOUR='100002', STCK_PRPR='2', ACML_VOL='1300'),   # older second
                 dict(STCK_CNTG_HOUR='100004', STCK_PRPR='3', ACML_VOL='1100')):  # smaller day total
        send(target, frame('H0STCNT0', late), at('10:00:09'))
        assert oci(target) == before
    # Several trades share one second, so the volume decides.
    send(target, frame('H0STCNT0', dict(STCK_CNTG_HOUR='100003', STCK_PRPR='163900', ACML_VOL='1201')))
    assert oci(target)['price'] == 163900


def test_several_records_wider_records_and_mixed_symbols():
    target = feed(OCI, SAMSUNG)
    send(target, frame('H0STCNT0', dict(ACML_VOL='1001', STCK_PRPR='164100'),
                       dict(ACML_VOL='1002', STCK_PRPR='164200'),
                       dict(ACML_VOL='7', STCK_PRPR='98500', MKSC_SHRN_ISCD=SAMSUNG), extra=2))
    rows = target.snapshot(at())['symbols']
    assert (rows[OCI]['price'], rows[OCI]['volume'], rows[SAMSUNG]['price']) == (164200, 1002, 98500)
    send(target, frame('H0STCNT0', dict(MKSC_SHRN_ISCD='000660', ACML_VOL='9999')))
    assert target.snapshot(at())['symbols'] == rows


@pytest.mark.parametrize('cut', [1, 5, 47, 60, 80])
def test_truncated_frame_is_refused_whole(cut):
    target = feed()
    send(target, frame('H0STCNT0'))
    before = oci(target)
    raw = frame('H0STCNT0', dict(ACML_VOL='1001', STCK_PRPR='1'), dict(ACML_VOL='1002', STCK_PRPR='2'))
    send(target, '^'.join(raw.split('^')[:-cut]))
    assert oci(target) == before
    assert target.dropped[p.PRICE, 'malformed'] == 1


def test_cut_that_still_divides_evenly_cannot_shift_fields():
    # 2 records x 47 fields less 2 looks like 2 x 46, the width KIS used before 2026-09.
    target = feed()
    raw = frame('H0STCNT0', dict(ACML_VOL='1001', STCK_PRPR='164100'), dict(ACML_VOL='1002', STCK_PRPR='2'))
    send(target, '^'.join(raw.split('^')[:-2]))
    assert (oci(target)['price'], oci(target)['volume']) == (164100, 1001)
    assert target.dropped[p.PRICE, 'unknown key'] == 1


@pytest.mark.parametrize('raw', ['', '0|', '0|H0STCNT0', '0|H0STCNT0|000|', '0|H0STCNT0|x|a^b', '0|OTHER|001|a'])
def test_nonsense_is_malformed(raw):
    with pytest.raises(p.Malformed):
        p.records(raw)


def test_blank_or_zero_price_is_never_published():
    target = feed()
    for bad in ('', '0', '-5', 'abc'):
        send(target, frame('H0STCNT0', dict(STCK_PRPR=bad)))
    assert oci(target)['price'] is None and oci(target)['receivedAt'] is None
    send(target, frame('H0STASP0', dict(ASKP1='0', ASKP_RSQN1='0')))      # locked at the upper limit
    assert (oci(target)['ask1'], oci(target)['askQty1'], oci(target)['bid1']) == (None, None, 164200)
    assert p.rate('5', '3.1') == p.rate('5', '-3.1') == -3.1
    assert p.rate('2', '-3.1') is p.rate('', '3.1') is p.rate('3', '1') is None


def test_outage_marks_everything_stale_until_new_data():
    target = feed()
    for tr in ('H0STCNT0', 'H0STASP0', 'H0STPGM0', 'H0STMKO0', 'H0UPCNT0'):
        send(target, frame(tr))
    target.disconnect()
    target.disconnect()                      # failed retries belong to the same outage
    down = target.snapshot(at('10:01:00'))
    row = down['symbols'][OCI]
    assert (down['connected'], row['receivedAt'], row['tradeAt']) == (False, None, '2026-12-23T10:00:00+09:00')
    assert all(row[name] is None for name in ('bid1', 'ask1', 'bidQty1', 'askQty1', 'program', 'vi', 'halted'))
    assert down['index'] == {'KOSPI': None}
    assert down['gaps'] == [{'from': '2026-12-23T10:00:05.000+09:00', 'to': None}]
    target.connect(at('10:01:30'))
    send(target, frame('H0STCNT0'), at('10:01:31'))        # the old trade sent again proves nothing
    up = target.snapshot(at('10:01:31'))
    assert up['connected'] and up['symbols'][OCI]['receivedAt'] is None
    assert up['gaps'] == [{'from': '2026-12-23T10:00:05.000+09:00', 'to': '2026-12-23T10:01:30.000+09:00'}]
    send(target, frame('H0STCNT0', dict(STCK_CNTG_HOUR='100132', ACML_VOL='1500')), at('10:01:32'))
    assert oci(target)['receivedAt'] == '2026-12-23T10:01:32.000+09:00'


def test_delayed_trade_is_shown_with_its_time_but_not_as_current():
    target = feed()
    send(target, frame('H0STCNT0'), at('10:03:00'))
    row = oci(target)
    assert (row['price'], row['tradeAt'], row['receivedAt']) == (164300, '2026-12-23T10:00:00+09:00', None)
    assert row['bid1'] is None and row['halted'] is None
    other = feed()
    send(other, frame('H0STCNT0', dict(BSOP_DATE='20261222')))            # yesterday
    send(other, frame('H0STCNT0', dict(STCK_CNTG_HOUR='153000')))         # not possible yet
    assert oci(other)['price'] is None


def test_restart_on_the_same_day_is_a_gap():
    old = feed().snapshot(at('10:00:00'))
    assert feed(previous=old, now=at('10:02:00')).gaps == [
        {'from': '2026-12-23T10:00:00.000+09:00', 'to': '2026-12-23T10:02:00.000+09:00'}]
    assert feed(previous=old, now=at('08:00:00', '2026-12-24')).gaps == []


def test_vi_and_halt_transitions():
    target = feed()
    assert (oci(target)['vi'], oci(target)['halted']) == (None, None)
    send(target, frame('H0STASP0'))
    send(target, frame('H0STCNT0'))
    assert (oci(target)['vi'], oci(target)['halted']) == (False, False)
    send(target, frame('H0STMKO0', dict(VI_CLS_CODE='Y')))
    send(target, frame('H0STASP0'))          # a book frame from just before cannot clear it
    assert oci(target)['vi'] is True
    send(target, frame('H0STASP0', dict(HOUR_CLS_CODE='C', BSOP_HOUR='100002')))
    send(target, frame('H0STMKO0'))
    assert oci(target)['vi'] is True         # released by one source only
    send(target, frame('H0STASP0', dict(BSOP_HOUR='100003')))
    assert oci(target)['vi'] is False
    send(target, frame('H0STMKO0', dict(TRHT_YN='Y')))
    assert oci(target)['halted'] is True
    send(target, frame('H0STMKO0', dict(MKOP_CLS_CODE='174')))
    assert oci(target)['halted'] is True
    send(target, frame('H0STMKO0', dict(MKOP_CLS_CODE='175')))
    assert oci(target)['halted'] is False


def test_unreadable_status_is_unknown_not_clear():
    target = feed()
    send(target, frame('H0STASP0'))
    send(target, frame('H0STCNT0'))
    send(target, frame('H0STMKO0', dict(VI_CLS_CODE='7', TRHT_YN='')))
    assert (oci(target)['vi'], oci(target)['halted']) == (None, None)
    send(target, frame('H0STMKO0'))
    assert (oci(target)['vi'], oci(target)['halted']) == (False, False)
    send(target, '0|H0STMKO0|001|010060^Y')
    assert (oci(target)['vi'], oci(target)['halted']) == (None, None)


def test_program_order_consistency_and_unit():
    target = feed()
    send(target, frame('H0STPGM0'))
    assert oci(target)['program']['netAmount'] is None       # no price yet to check the unit against
    send(target, frame('H0STCNT0'))
    millions = dict(SELN_TR_PBMN='49', SHNU_TR_PBMN='16', NTBY_TR_PBMN='-33')
    send(target, frame('H0STPGM0', millions))
    assert oci(target)['program']['netAmount'] == -33_000_000
    send(target, frame('H0STPGM0', dict(SELN_CNQN='299', NTBY_CNQN='-199')))        # smaller day total
    send(target, frame('H0STPGM0', dict(STCK_CNTG_HOUR='095959', SELN_CNQN='900', NTBY_CNQN='-800')))
    assert oci(target)['program']['netQty'] == -200
    send(target, frame('H0STPGM0', dict(NTBY_CNQN='200')))
    assert oci(target)['program'] is None


def test_fill_notice_reveals_no_account_or_order():
    key, iv = 'k'*32, 'i'*16
    tr, rows = p.records(encrypted('H0STCNI0', key, iv), (key, iv))
    assert (tr, rows) == ('H0STCNI0', [dict(key=OCI, filled='2')])
    for secret in (None, (None, None), ('x'*32, iv)):
        with pytest.raises(p.Malformed) as caught:
            p.records(encrypted('H0STCNI0', key, iv), secret)
        assert caught.value.tr == 'H0STCNI0' and 'FAKE' not in repr(caught.value)


def test_control_messages():
    def message(**body):
        return json.dumps(dict(header=dict(tr_id='H0STCNI0', tr_key='FAKEUSER'), body=body))
    ok = p.control(message(rt_cd='0', msg_cd='OPSP0000', msg1='SUBSCRIBE SUCCESS', output=dict(key='k', iv='i')))
    assert ok['ok'] and ok['secret'] == ('k', 'i') and 'FAKEUSER' not in str(ok)
    assert p.control(message(rt_cd='9', msg_cd='OPSP8996', msg1='ALREADY IN USE appkey'))['inUse']
    assert p.control(message(rt_cd='9', msg_cd='?', msg1='already in use'))['inUse']
    assert p.control(message(rt_cd='9', msg_cd='OPSP0011', msg1='invalid approval : NOT FOUND'))['badKey']
    assert p.control('{"header":{"tr_id":"PINGPONG","datetime":"20261223100000"}}')['tr'] == 'PINGPONG'
    for raw in ('{', '[]', '{}', 'null'):
        with pytest.raises(p.Malformed):
            p.control(raw)


def test_failed_write_leaves_the_old_file(tmp_path, monkeypatch):
    path = tmp_path/'latest.json'
    s.save(path, dict(n=1))
    assert path.stat().st_mode & 0o777 == 0o600
    with pytest.raises(ValueError):
        s.save(path, dict(n=float('nan')))
    with monkeypatch.context() as patch:
        patch.setattr(s.os, 'replace', lambda *names: (_ for _ in ()).throw(OSError('disk')))
        with pytest.raises(OSError):
            s.save(path, dict(n=2))
    assert s.load(path) == dict(n=1)
    path.write_text('{"half":')
    assert s.load(path) == s.load(tmp_path/'none') == {}


def test_killed_writer_leaves_a_whole_file(tmp_path):
    path = tmp_path/'latest.json'
    code = ('import sys,pathlib\nfrom tools.swing_feed_state import save\nn=0\n'
            'while True:\n n+=1\n save(pathlib.Path(sys.argv[1]), dict(n=n, pad="x"*200000))')
    writer = subprocess.Popen([sys.executable, '-B', '-c', code, str(path)])
    try:
        deadline = time.monotonic()+20
        while not path.exists() and time.monotonic() < deadline:
            time.sleep(.02)
        time.sleep(.2)
    finally:
        os.kill(writer.pid, signal.SIGKILL)
        writer.wait()
    value = json.loads(path.read_text())
    assert value['n'] >= 1 and len(value['pad']) == 200000


def test_restart_does_not_revalidate_repeated_trade():
    target = feed()
    send(target, frame(p.PRICE))
    other = feed(previous=target.snapshot(at()), now=at('10:00:06'))
    send(other, frame(p.PRICE), at('10:00:07'))
    send(other, frame(p.PRICE, dict(ACML_VOL='999', STCK_PRPR='1')), at('10:00:07'))
    assert oci(other)['receivedAt'] is None and oci(other)['price'] == 164300
    send(other, frame(p.PRICE, dict(STCK_CNTG_HOUR='100008', ACML_VOL='1234')), at('10:00:09'))
    assert oci(other)['receivedAt'] == '2026-12-23T10:00:09.000+09:00'


def test_unknown_book_phase_and_future_trade_do_not_look_normal():
    target = feed()
    send(target, frame(p.BOOK))
    send(target, frame(p.BOOK, dict(HOUR_CLS_CODE='?')))
    assert oci(target)['vi'] is None
    send(target, frame(p.PRICE, dict(STCK_CNTG_HOUR='100015')))
    assert oci(target)['receivedAt'] is None


def test_book_timestamp_is_not_refreshed_by_heartbeat_or_trade():
    target = feed()
    send(target, frame('H0STASP0'))
    stamp = oci(target)['bookAt']
    send(target, frame('H0STCNT0'), at('10:00:06'))
    assert stamp == s.iso(at()) == oci(target, at('10:00:20'))['bookAt']
    target.disconnect()
    assert oci(target)['bookAt'] is None


@pytest.mark.parametrize('sent,kept', [
    (dict(HOUR_CLS_CODE='A', ANTC_CNPR='164000', ANTC_CNQN='1200'), dict(phase='A', price=164000, qty=1200)),
    (dict(HOUR_CLS_CODE='', ANTC_CNPR='0', ANTC_CNQN='0'), dict(phase=None, price=None, qty=None)),
    (dict(HOUR_CLS_CODE='A', ANTC_CNPR='', ANTC_CNQN='x'), dict(phase='A', price=None, qty=None)),
    (dict(HOUR_CLS_CODE='<b>', ANTC_CNPR='-164000', ANTC_CNQN='1.5'), dict(phase=None, price=None, qty=None))])
def test_the_auction_fields_are_kept_as_sent_or_unknown(sent, kept):
    target = feed()
    send(target, frame(p.BOOK, sent))
    assert oci(target)['auction'] == kept and oci(target)['bookAt'] == s.iso(at())
    assert oci(target)['vi'] is None        # An unread phase is still not "no VI".
    target.disconnect()
    assert oci(target)['auction'] is None


# A status frame that could not be read

BAD = '0|H0STMKO0|001|010060^Y'
SHORT = ['010060', 'N', '', '', '', '', '', '00', 'N', 'N']       # the 10 columns of the older official sample


def clock(second, start='11:54:17'):
    return at(start)+timedelta(seconds=second)


class Tape:
    """Two symbols on one connection. Every frame has the exchange time of its second."""
    def __init__(self):
        self.feed, self.total = feed(OCI, SAMSUNG, now=clock(-60)), 1000

    def book(self, second, code=OCI, phase='0', late=0):
        send(self.feed, frame('H0STASP0', dict(MKSC_SHRN_ISCD=code, HOUR_CLS_CODE=phase,
                                               BSOP_HOUR=clock(second-late).strftime('%H%M%S'))), clock(second))

    def trade(self, second, code=OCI, halted='N', late=0):
        self.total += 1
        send(self.feed, frame('H0STCNT0', dict(MKSC_SHRN_ISCD=code, TRHT_YN=halted, ACML_VOL=str(self.total),
                                               STCK_CNTG_HOUR=clock(second-late).strftime('%H%M%S'))), clock(second))

    def status(self, second, raw=BAD, **values):
        send(self.feed, frame('H0STMKO0', values) if values else raw, clock(second))

    def both(self, second, code=OCI):
        self.book(second, code)
        self.trade(second, code)

    def state(self, second, code=OCI):
        row = self.feed.snapshot(clock(second))['symbols'][code]
        return row['vi'], row['halted']


UNKNOWN, CLEAR = (None, None), (False, False)


def test_the_interruption_of_20261229_clears_each_symbol_by_itself():
    tape, clear, unclear = Tape(), {}, {}
    for second in range(-5, 260):
        interrupted = 0 <= second < 132
        tape.both(second, SAMSUNG)
        if interrupted:
            tape.book(second, phase='CB'[second % 2])
        else:
            tape.both(second)
        if second == 0:
            tape.status(second)
        for code in (OCI, SAMSUNG):
            if tape.state(second, code) == CLEAR:
                clear.setdefault(code, []).append(second)
        unclear[second] = tape.feed.snapshot(clock(second)).get('unclear')
        if interrupted:
            assert tape.state(second)[0] is not False and tape.state(second)[1] is None
    assert clear[SAMSUNG] == [*range(-5, 0), *range(60, 260)]
    assert clear[OCI] == [*range(-5, 0), *range(191, 260)]      # 60 s after the last frame of the interruption, at +131 s
    assert unclear[59][SAMSUNG] == dict.fromkeys(('unknown', 'blocked'), s.iso(clock(0)))
    assert unclear[190] == {OCI: dict.fromkeys(('unknown', 'blocked'), s.iso(clock(0)))} and unclear[191] is None


def test_both_witnesses_are_needed_and_none_may_be_early_or_late():
    tape = Tape()
    tape.both(-1)
    tape.status(0)
    tape.both(59)
    assert tape.state(59) == UNKNOWN
    tape.book(70)
    assert tape.state(70) == UNKNOWN            # no trade: a halt of trading looks the same
    tape.trade(71, late=12)                     # arrives now, but was made before
    assert tape.state(71) == UNKNOWN
    tape.trade(90, late=16)                     # too old to count as current
    assert tape.state(90) == UNKNOWN
    tape.trade(91)
    assert tape.state(91) == CLEAR
    other = Tape()
    other.status(0)
    other.trade(61)
    assert other.state(500) == UNKNOWN          # no book
    other.book(501)
    assert other.state(501) == CLEAR


@pytest.mark.parametrize('disturb', [
    lambda t: t.status(50), lambda t: t.book(50, phase='C'), lambda t: t.book(50, phase='B'), lambda t: t.book(50, phase=''),
    lambda t: t.book(50, phase='C', late=30), lambda t: t.trade(50, halted='Y'), lambda t: t.trade(50, halted='')])
def test_anything_abnormal_starts_the_waiting_again(disturb):
    tape = Tape()
    tape.status(0)
    disturb(tape)
    tape.both(109)
    assert tape.state(109) != CLEAR
    tape.both(110)
    assert tape.state(110) == CLEAR


def test_a_new_phase_takes_back_the_proof_of_the_other_source():
    tape = Tape()
    tape.status(0)
    tape.trade(65)
    tape.book(66, phase='C')
    tape.book(70)
    tape.book(130)
    assert tape.state(130) == UNKNOWN
    tape.trade(131)
    assert tape.state(131) == CLEAR


@pytest.mark.parametrize('said,left', [
    (dict(VI_CLS_CODE='Y'), (True, False)), (dict(TRHT_YN='Y'), (False, True)), (dict(MKOP_CLS_CODE='174'), (False, True)),
    (dict(MKOP_CLS_CODE='164'), (False, True))])
def test_a_status_that_was_read_well_needs_three_minutes_of_normal_trading(said, left):
    tape = Tape()
    tape.status(0, **said)
    tape.both(179)
    assert tape.state(179) == left
    tape.status(180)                            # a bad frame does not weaken it, and the waiting starts again
    assert None in tape.state(180)
    tape.both(240)                              # what was not read is over after one minute, the yes is not
    assert tape.state(240) == left
    tape.both(359)
    assert tape.state(359) == left
    tape.book(360)
    assert tape.state(360) == left              # still no trade
    tape.trade(361)
    assert tape.state(361) == CLEAR
    tape.status(362, **said)
    tape.status(363, VI_CLS_CODE='N')
    assert tape.state(363) == CLEAR and OCI not in tape.feed.doubt


def test_an_interruption_whose_end_was_not_read_does_not_last_all_day():
    tape = Tape()
    tape.status(0, VI_CLS_CODE='Y')
    for second in range(130):
        tape.book(second, phase='CB'[second % 2])
    tape.status(130)
    for second in range(130, 310):
        tape.both(second)
        assert tape.state(second)[0] is True
    tape.both(310)
    assert tape.state(310) == CLEAR


def test_an_unread_value_clears_like_a_bad_frame_and_a_good_status_at_once():
    tape = Tape()
    tape.both(0)
    tape.status(0, VI_CLS_CODE='7', TRHT_YN='N')
    assert tape.state(0) == (None, False)
    tape.both(60)
    assert tape.state(60) == CLEAR
    tape.status(61)
    tape.status(62, VI_CLS_CODE='N')
    assert tape.state(62) == CLEAR and OCI not in tape.feed.doubt


def test_a_new_connection_forgets_the_bad_frame_and_starts_the_clock_again():
    tape = Tape()
    tape.status(0)
    tape.state(0)
    tape.feed.disconnect()
    assert 'unclear' not in tape.feed.snapshot(clock(5))
    tape.feed.connect(clock(10))
    assert tape.feed.snapshot(clock(10))['unclear'][OCI] == dict.fromkeys(('unknown', 'blocked'), s.iso(clock(10)))
    assert tape.state(11) == UNKNOWN
    tape.both(12)
    assert tape.state(12) == CLEAR


def test_an_interruption_that_was_read_is_blocked_but_not_unknown():
    tape = Tape()
    tape.both(0)
    tape.status(1, VI_CLS_CODE='Y')
    assert tape.feed.snapshot(clock(1))['unclear'][OCI] == dict(blocked=s.iso(clock(1)))


def test_both_official_widths_are_read_and_a_shifted_column_never_looks_clear():
    def after(*fields):
        tape = Tape()
        tape.both(0)
        tape.status(1, '0|H0STMKO0|001|'+'^'.join(fields))
        return tape.state(1)
    long = [*SHORT, 'KRX']
    assert after(*SHORT) == after(*long) == CLEAR
    for row in (SHORT, long):
        assert after(*row[:8], 'Y', *row[9:]) == (True, False)
        assert after('010060', 'Y', *row[2:]) == (False, True)
        interrupted = [*row[:8], 'Y', *row[9:]]
        for missing in range(8):                # one column less before the VI flag
            assert after(*interrupted[:missing], *interrupted[missing+1:]) != CLEAR
        for extra in range(1, 9):               # one more, as from a "^" inside the reason text
            assert after(*interrupted[:extra], 'x', *interrupted[extra:]) != CLEAR
    assert after(*SHORT[:-1]) == UNKNOWN
    assert after('N', *SHORT[1:]) == UNKNOWN    # not our symbol, so nobody knows whose status it is
