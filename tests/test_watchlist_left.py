"""A stock that leaves the watchlist: its records stay, no job asks for it, and nothing reports it as missing."""
from datetime import datetime, timedelta
import json
from types import SimpleNamespace

import pytest

from mi_service import locate
from tests.test_watchlist import backup_inputs  # noqa: F401
from tools import kis_titles, selected_paper, swing_health, swing_live_symbols, watchlist as w

OCI, SL, SAMSUNG = '010060', '005850', '005930'
NAMES = {SL: '에스엘', SAMSUNG: '삼성전자', OCI: 'OCI홀딩스'}


@pytest.fixture
def home(tmp_path, monkeypatch):
    home = tmp_path/'prism-watchlist'
    home.mkdir(mode=0o700)
    root = tmp_path/locate.DB1
    root.mkdir()
    (tmp_path/locate.SWITCH).write_text(json.dumps(dict(version=1, stores={'prism-watchlist/market': 'stores/watch'})))
    rows = {code: dict(name=name, role='watch', sealed=[['2026-07-13', '2026-09-10']] if code != SAMSUNG else [])
            for code, name in NAMES.items()}
    rows['000660'] = dict(name='SK하이닉스', role='research', sealed=[])
    (tmp_path/locate.REGISTRY).write_text(json.dumps(dict(version=1, symbols=rows)))
    monkeypatch.setattr(w, 'HOME', home)
    monkeypatch.setattr(w, 'REGISTRY', home/'symbols.json')
    w.save(w.REGISTRY, NAMES)
    return home


def test_leave_and_return_keep_the_row(home, monkeypatch):
    file = home.parent/locate.REGISTRY
    before = json.loads(file.read_bytes())
    assert locate.left(w.REGISTRY) == {} and selected_paper.books(home) == selected_paper.SYMBOLS
    w.leave(SAMSUNG)
    today = datetime.now(w.KST).date().isoformat()
    assert locate.left(w.REGISTRY) == {SAMSUNG: dict(name='삼성전자', left=today)}
    assert w.active() == w.read(w.REGISTRY) == {SL: '에스엘', OCI: 'OCI홀딩스'}
    assert selected_paper.books(home) == (OCI, SL)
    with pytest.raises(ValueError):
        w.leave(SAMSUNG)
    # Adding it again would collect it as a new stock.
    monkeypatch.setattr(w, 'sync', lambda *_, **__: pytest.fail('no request'))
    with pytest.raises(ValueError, match='LEFT_SYMBOL'):
        w.add(SAMSUNG, '삼성전자')
    w.leave(SAMSUNG, back=True)
    assert json.loads(file.read_bytes()) == before and w.read(w.REGISTRY) == NAMES


@pytest.mark.parametrize('code', [OCI, SL, '000660', '123456'])
def test_live_research_and_unknown_stocks_cannot_leave(home, code):
    (home.parent/('prism-live-'+SL)).mkdir()
    before = (home.parent/locate.REGISTRY).read_bytes()
    with pytest.raises(ValueError):
        w.leave(code)
    with pytest.raises(ValueError):
        w.leave(code, back=True)
    assert (home.parent/locate.REGISTRY).read_bytes() == before


def test_an_unreadable_registry_hides_no_book(home):
    (home.parent/locate.REGISTRY).write_text('{')
    assert selected_paper.books(home) == selected_paper.SYMBOLS


def test_backup_keeps_the_records_of_a_stock_that_left(backup_inputs, tmp_path, monkeypatch):
    import tarfile
    w.save(w.HOME/'005930/forward/selection.json', {'policy': 's1'})
    monkeypatch.setattr(w, 'left', lambda path: {SAMSUNG: {}})
    w.backup(tmp_path/'private')
    snapshot, = (tmp_path/'private').iterdir()
    with tarfile.open(snapshot/'records.tar.gz') as archive:
        assert 'watch/005930/forward/selection.json' in archive.getnames()


@pytest.mark.parametrize('gone', [False, True])
def test_health_and_the_paper_run_ask_only_for_books_that_go_on(home, monkeypatch, capsys, gone):
    selection = home/OCI/'forward/selection.json'
    w.save(selection, {})
    if gone:
        w.leave(SAMSUNG)
    capsys.readouterr()
    codes = [OCI, SL] if gone else [OCI, SL, SAMSUNG]
    asked = []

    def run(cmd, **_):
        asked.extend(cmd[3:])
        return SimpleNamespace(stdout='active\n'*len(cmd[3:]))
    monkeypatch.setattr(swing_health.subprocess, 'run', run)
    assert swing_health.services()['state'] == 'ok'
    assert [u for u in asked if 'paper-morning' in u] == ['prism-paper-morning@'+c+'.timer' for c in codes[1:]]
    rows = {}
    monkeypatch.setattr(swing_health, 'tick', lambda *_, **__: None)
    swing_health.automation(datetime(2026, 12, 30, 9, 30, tzinfo=w.KST), dict(open='09:00', close='15:30'),
                            lambda key, fn: rows.update({key: fn}))
    assert [key for key in rows if key.startswith('paper')] == ['paper'+code for code in codes]
    monkeypatch.setattr(selected_paper, 'HOME', home)
    monkeypatch.setattr(selected_paper, 'selection', lambda _, ticker: dict(ticker=ticker))
    monkeypatch.setattr('sys.argv', ['selected_paper', 'status'])
    monkeypatch.delenv('PRISM_PAPER_EXPECT_ROOT', raising=False)
    assert selected_paper.main() == 0
    assert [json.loads(line)['ticker'] for line in capsys.readouterr().out.splitlines()] == codes


@pytest.mark.parametrize('gone', [False, True])
def test_titles_flows_and_archive_ask_only_for_the_watchlist(home, tmp_path, monkeypatch, gone):
    from tools import swing_feed, swing_minute_archive, swing_session, watch_prices
    if gone:
        w.leave(SAMSUNG)
    codes = [OCI, SL] if gone else [OCI, SL, SAMSUNG]
    seen = {}
    monkeypatch.setattr(watch_prices, 'HOME', home)
    monkeypatch.setenv('PRISM_KIS_TITLES_ROOT', str(tmp_path/'titles'))
    monkeypatch.setattr(swing_health, 'calendar', lambda _: ('2026-12-29', dict(open='09:00')))
    monkeypatch.setattr(swing_health, 'minute_client', lambda: None)
    monkeypatch.setattr(kis_titles.signal, 'signal', lambda *_: None)
    monkeypatch.setattr(kis_titles, 'daily', lambda *_, codes, **__: seen.update(titles=codes) or 0)
    assert kis_titles.main() == 0
    assert list(seen['titles']) == [code for code in kis_titles.DAILY if code in codes]

    # The archive keeps its three symbols and asks for the ones still watched.
    a = swing_minute_archive
    monkeypatch.setattr(a, 'ROOT', tmp_path/'archive')
    source = SimpleNamespace(config={}, cal=SimpleNamespace(covers=lambda _: True))
    monkeypatch.setattr(a.w, 'Store', lambda *_: source)
    monkeypatch.setattr(a, 'open_archive', lambda *_: source)
    monkeypatch.setattr(a, 'roll_calendar', lambda store, _: store)
    monkeypatch.setattr(a.w, 'daily_due', lambda *_: [])
    monkeypatch.setattr(a.w, 'minute_client', lambda: None)
    monkeypatch.setattr(a, 'collect', lambda *_, codes, **__: seen.update(archive=codes) or 0)
    monkeypatch.setattr(a, 'audit', lambda *_: dict(symbols={}))
    monkeypatch.setattr('sys.argv', ['archive', 'collect'])
    assert a.main() == 0 and seen['archive'] == [code for code in a.TICKERS if code in codes]
    assert a.TICKERS == (OCI, SL, SAMSUNG)

    session = dict(date='2026-12-30', open='09:00', close='15:30')
    monkeypatch.setattr(swing_feed, 'main', lambda args: seen.update(flows=args) or 0)
    now = datetime.now(w.KST)
    monkeypatch.setattr(swing_health, 'calendar_info', lambda _: (None, session, None))
    monkeypatch.setattr(swing_session, 'window', lambda *_: (now, now+timedelta(hours=1)))
    monkeypatch.setattr(swing_session, 'wait_until', lambda _: now)
    assert swing_session.main('flows') == 0
    assert seen['flows'] == ['flows', '--symbols', *codes]

    (home.parent/locate.REGISTRY).write_text('{')       # An unreadable registry takes no stock away.
    assert a.main() == 0 and seen['archive'] == [OCI, SL, SAMSUNG]
    assert swing_session.main('flows') == 0 and seen['flows'][2:] == [OCI, SL, SAMSUNG]


def test_a_stock_that_left_cannot_be_approved(home, monkeypatch):
    w.leave(SAMSUNG)
    at = datetime(2026, 12, 30, 17, tzinfo=w.KST)
    assert '관심종목에 등록되어 있지 않습니다.' in swing_live_symbols.missing(SAMSUNG, at)


def test_leave_and_return_name_the_timers_and_touch_none(home, monkeypatch, capsys):
    monkeypatch.setattr(w.subprocess, 'run', lambda *_, **__: pytest.fail('no timer is started or stopped'))
    names = 'prism-paper-morning@005930.timer prism-paper-cover@005930.timer'
    w.leave(SAMSUNG)
    assert capsys.readouterr().out.splitlines() == ['005930 LEFT', '이제 다음 타이머를 직접 꺼 주십시오: '+names]
    w.leave(SAMSUNG, back=True)
    assert capsys.readouterr().out.splitlines() == ['005930 WATCH', '이제 다음 타이머를 직접 켜 주십시오: '+names]
    monkeypatch.setattr(w, 'sync', lambda *_, **__: None)
    monkeypatch.setattr(w, 'diagnose', lambda _: None)
    w.add('010120', 'LS ELECTRIC')
    w.leave('010120')       # it has no paper book and no such timers
    assert capsys.readouterr().out.splitlines() == ['010120 LEFT']
