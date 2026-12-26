"""Fill messages from a synthetic ledger. No broker, no channel."""
from datetime import datetime, timedelta

import pytest

from mi_service.store import encode
from tools import swing_alert as alert

AT = datetime.fromisoformat('2026-12-24T09:31:00+09:00')
STAMP = '2026-12-24T09:30:40+09:00'


@pytest.fixture()
def book(tmp_path, monkeypatch):
    monkeypatch.setattr(alert, 'HOME', tmp_path/'alerts')
    monkeypatch.setattr(alert, 'LIVE', tmp_path/'live')
    monkeypatch.setattr(alert, 'channel', lambda: None)
    monkeypatch.setattr(alert.ops_alert, 'send_ops_alert_sync', lambda *_: pytest.fail('network'))
    rows = []

    def write(*events, book='LIVE/r5'):
        folder = tmp_path/'live'/'2026-12-24'
        folder.mkdir(parents=True, exist_ok=True)
        for e in events:
            rows.append(dict(dict(seq=len(rows)+1, at=STAMP, book=book), **e))
        (folder/'events.jsonl').write_bytes(b''.join(encode(r).encode()+b'\n' for r in rows))
        (folder/'events.jsonl').chmod(0o600)

    sent = []
    write.sent = sent
    write.send = lambda text: not sent.append(text)
    return write


DAY = dict(type='session', date='2026-12-24', priorClose=181100)
PLAN = dict(type='plan', signal=1, anchor=200000, buys=[])
BUY = dict(type='intent', id='buy-1', side='buy', stage=1, limit=169000, qty=3, reason=None)


def test_each_fill_is_told_once_without_prices_or_quantities(book):
    book(DAY, PLAN, BUY)
    assert alert.fills(AT, book.send) and book.sent == []
    book(dict(type='fill', id='buy-1', filled=1, amount=169000))
    assert alert.fills(AT, book.send)
    book(dict(type='fill', id='buy-1', filled=2, amount=338000), dict(type='fill', id='buy-1', filled=3, amount=507000))
    assert alert.fills(AT+timedelta(minutes=1), book.send)
    assert alert.fills(AT+timedelta(minutes=2), book.send)
    assert len(book.sent) == 2
    assert '09:30 1차 매수가 일부 체결됐습니다. (전 거래일 종가 대비 -6.7%)' in book.sent[0]
    assert book.sent[1].count('[체결]') == 1 and '1차 매수가 모두 체결' in book.sent[1]
    assert not any(x in ''.join(book.sent) for x in ('169', '507', '원', '3주', 'buy-1'))


@pytest.mark.parametrize('reason, stage, text', [('TARGET', 2, '2차 매도가 모두 체결됐습니다. (목표가 익절)'),
                                                 ('STOP', None, '매도가 모두 체결됐습니다. (손절)'),
                                                 ('TIME', None, '(보유 기한 종료)'), ('NEW', None, '(기타)')])
def test_a_sale_names_its_reason(book, reason, stage, text):
    book(dict(type='intent', id='sell-1', side='sell', stage=stage, limit=190000, qty=2, reason=reason),
         dict(type='fill', id='sell-1', filled=2, amount=380000))
    assert alert.fills(AT, book.send)
    assert text in book.sent[0]


@pytest.mark.parametrize('session', [[], [dict(type='session', date='2026-12-24')]])
def test_without_the_last_close_there_is_no_percent(book, session):
    book(*session, PLAN, BUY, dict(type='fill', id='buy-1', filled=3, amount=507000))
    assert alert.fills(AT, book.send) and book.sent[0].endswith('1차 매수가 모두 체결됐습니다.')


def test_practice_fills_are_silent_and_an_absent_ledger_is_normal(book):
    assert alert.fills(AT, book.send)
    book(PLAN, BUY, dict(type='fill', id='buy-1', filled=3, amount=1), book='DRY_RUN/r5')
    assert alert.fills(AT, book.send)
    assert book.sent == []


def test_a_failed_message_is_repeated_and_does_not_use_the_budget_of_faults(book):
    book(PLAN, BUY, dict(type='fill', id='buy-1', filled=3, amount=507000))
    for i in range(alert.HOURLY_LIMIT):
        assert not alert.fills(AT+timedelta(minutes=i), lambda _: False)
    assert alert.fills(AT+timedelta(minutes=10), book.send) and book.sent == []        # the channel gets a rest
    assert alert.routine_count(alert.load(), AT+timedelta(minutes=10)) == 0
    assert alert.fills(AT+timedelta(minutes=70), book.send)
    assert len(book.sent) == 1


def test_the_next_day_starts_from_its_own_ledger(book):
    book(PLAN, BUY, dict(type='fill', id='buy-1', filled=3, amount=507000))
    assert alert.fills(AT, book.send)
    assert alert.fills(AT+timedelta(days=1), book.send)
    assert len(book.sent) == 1 and alert.load()['fills'] == dict(day='2026-12-25', seq=0)
