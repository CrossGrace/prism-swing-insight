"""LS ELECTRIC (010120) on the watchlist: its data is stored like that of the others, and it can never trade real money."""
import argparse
from datetime import datetime, timedelta
import json

import pytest

from mi_service import locate
from tests.test_watchlist_left import OCI, SAMSUNG, SL, home  # noqa: F401
from tools import (kis_titles, selected_paper, swing_alert, swing_feed, swing_health, swing_live_approval, swing_live_executor,
                   swing_live_kis, swing_live_symbols, swing_session, watch_prices, watchlist as w)

LS = '010120'


def add(monkeypatch):
    monkeypatch.setattr(w, 'sync', lambda *_, **__: None)
    monkeypatch.setattr(w, 'diagnose', lambda _: None)
    w.add(LS, 'LS ELECTRIC')


def session(monkeypatch, now):
    monkeypatch.setattr(swing_health, 'calendar_info', lambda _: (None, dict(date='2027-01-04', open='09:00', close='15:30'), None))
    monkeypatch.setattr(swing_session, 'window', lambda *_: (now, now+timedelta(hours=1)))
    monkeypatch.setattr(swing_session, 'wait_until', lambda _: now)


@pytest.mark.parametrize(('left', 'added', 'flows', 'titles'), [
    (False, False, (OCI, SL, SAMSUNG), (OCI, SL, SAMSUNG)),         # the code alone changes nothing
    (True, False, (OCI, SL), (OCI, SL)),
    (True, True, (OCI, SL, LS), (OCI, SL, LS)),
    (False, True, (OCI, SL, SAMSUNG, LS), (OCI, SL, SAMSUNG))])     # the morning has calls for three stocks
def test_flows_and_titles_follow_the_watchlist(home, tmp_path, monkeypatch, left, added, flows, titles):  # noqa: F811
    if left:
        w.leave(SAMSUNG)
    if added:
        add(monkeypatch)
    seen = {}
    monkeypatch.setattr(watch_prices, 'HOME', home)
    monkeypatch.setenv('PRISM_KIS_TITLES_ROOT', str(tmp_path/'titles'))
    monkeypatch.setattr(swing_health, 'calendar', lambda _: ('2026-12-30', dict(open='09:00')))
    monkeypatch.setattr(swing_health, 'minute_client', lambda: None)
    monkeypatch.setattr(kis_titles.signal, 'signal', lambda *_: None)
    monkeypatch.setattr(kis_titles, 'daily', lambda *_, codes, **__: seen.update(titles=codes) or 0)
    monkeypatch.setattr(swing_feed, 'main', lambda args: seen.update(flows=args) or 0)
    session(monkeypatch, datetime.now(w.KST))
    assert kis_titles.main() == 0 == swing_session.main('flows')
    assert seen == dict(titles=titles, flows=['flows', '--symbols', *flows])
    assert selected_paper.books(home) == tuple(code for code in flows if code != LS)       # no paper book for LS
    (home.parent/locate.REGISTRY).write_text('{')
    assert selected_paper.watched(home) == (OCI, SL, SAMSUNG)


def test_its_titles_count_with_its_own_words():
    titles = ('LS ELECTRIC, 초고압 변압기 수주', 'LS일렉트릭 신고가', '코스피 마감')
    assert kis_titles.quality(LS, [dict(tagged=True, title=title) for title in titles]) == dict(
        status='OK', titles=3, tagged=3, nameHit=2)


def test_another_name_at_the_broker_registers_nothing(home, monkeypatch):  # noqa: F811
    before = (home.parent/locate.REGISTRY).read_bytes(), w.REGISTRY.read_bytes()

    def refuse(*_, **__):
        raise ValueError('ISSUER_MISMATCH')
    monkeypatch.setattr(w, 'sync', refuse)
    with pytest.raises(ValueError, match='ISSUER_MISMATCH'):
        w.add(LS, 'LS ELECTRIC')
    assert ((home.parent/locate.REGISTRY).read_bytes(), w.REGISTRY.read_bytes()) == before


def test_no_approval_no_live_feed_and_no_order(home, monkeypatch):  # noqa: F811
    """On the watchlist, and even with a live folder that holds an approval made by hand."""
    add(monkeypatch)
    assert LS in w.active() and LS not in swing_live_symbols.NAMES
    root, folder = home.parent/'prism-live-oci', home.parent/(swing_live_symbols.PREFIX+LS)
    for path in (root, folder):
        path.mkdir(mode=0o700)
    for name in swing_live_approval.STANDING.values():
        (folder/name).write_text(json.dumps(dict(at='2027-01-04T08:00:00+09:00')))
    # Every live command reads the stock with this function: approval, start, stop and status.
    for text in (LS, 'LS ELECTRIC'):
        with pytest.raises(argparse.ArgumentTypeError):
            swing_live_executor.symbol(text)
    with pytest.raises(KeyError):
        swing_live_symbols.config(LS, root)
    monkeypatch.setattr(swing_live_kis.penny, 'Broker', lambda: pytest.fail('no broker for this stock'))
    with pytest.raises(Exception, match='ticker'):
        swing_live_kis.KisBroker(LS)
    monkeypatch.setattr(swing_alert, 'LIVE', root)
    now = datetime(2027, 1, 4, 8, 45, tzinfo=w.KST)
    assert LS not in {cfg.ticker for cfg in (*swing_live_symbols.taking_part(root, lambda: now), *swing_session.recorded())}
    seen = []
    session(monkeypatch, now)
    monkeypatch.setattr(swing_session.subprocess, 'check_output', lambda *_, **__: b'')
    monkeypatch.setattr(swing_feed, 'ROOT', home.parent/'feed')
    monkeypatch.setattr(swing_feed, 'main', lambda args: seen.append(args) or 0)
    assert swing_session.main('feed') == 0 and seen and LS not in seen[0]
