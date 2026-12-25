"""tools.db1_gather on small made-up source files. No network, no real prices."""
from contextlib import closing
from datetime import datetime
import fcntl
import hashlib
import json
import sqlite3
import subprocess
import sys
from types import SimpleNamespace

import pytest

from tools import db1, db1_gather as g, kis_titles

OCI, SAMSUNG, HYNIX = '010060', '005930', '000660'
PRIOR, DAY = '2026-12-23', '2026-12-24'
AT = '2026-12-24T11:41:00.000000+00:00'


def write(file, value):
    file.parent.mkdir(parents=True, exist_ok=True)
    file.write_text(json.dumps(value, ensure_ascii=False))
    return file


def fred(state, received, **series):
    write(state/'prism-display-fred/history.json', dict(version=1, checkedAt=received, series={
        'FRED.'+code: dict(received=received, error=None, rows=[dict(date=day, value=value) for day, value in rows])
        for code, rows in series.items()}))


def receipt(state, received, code, day, value, source='KIS'):
    row = dict(date=day, value=value, source=source, received=received)
    write(state/'prism-display-fred/index-receipts'/(received.replace(':', '')+'.json'), dict(
        snapshot=dict(version=1, checkedAt=received, series={code: dict(rows=[row], error=None)}), collected={code: [row]}))


def titles(n, day=PRIOR):
    return [dict(id=str(i), publishedAt=f'{day}T10:00:{i:02}+09:00', title=f'제목 {i}', tagged=True) for i in range(n)]


def packet(state, symbol, count, value=5000.5):
    body = kis_titles.packet(symbol, DAY, PRIOR, titles(count), value, (1, None), live=True)
    return write(state/'prism-kis-titles'/DAY/(symbol+'.json'), body)


def answered(state, **hashes):
    write(state/'prism-kis-titles/answered'/(DAY+'.json'), dict(version=1, day=DAY, answered=hashes))


def rebuilt(state, *packets):
    file = state/'prism-swing-news-reconstructed/reconstructed.sqlite3'
    file.parent.mkdir()
    with closing(sqlite3.connect(file)) as db, db:
        kis_titles.init_packets(db)
        for symbol, day, previous, count, value in packets:
            body = kis_titles.packet(symbol, day, previous, titles(count, previous), value, (1, 2))
            db.execute('INSERT INTO packets(ticker,day,payload) VALUES(?,?,?)', (symbol, day, json.dumps(body)))
        db.execute('CREATE TABLE index_repairs(observed_day,value,recorded)')
        db.execute("INSERT INTO index_repairs VALUES('2026-12-21',4900.5,'2026-12-22T10:15:12.818885+00:00')")
    return file


@pytest.fixture
def state(tmp_path):
    state = tmp_path/'state'
    write(state/db1.SWITCH, dict(version=1, stores={'prism-watchlist/market': 'stores/watch'}))
    write(state/db1.REGISTRY, dict(version=1, symbols={
        OCI: dict(name='OCI홀딩스', role='watch', sealed=[]), SAMSUNG: dict(name='삼성전자', role='watch', sealed=[]),
        HYNIX: dict(name='SK하이닉스', role='research', sealed=[['2026-08-11', '2026-12-22']])}))
    fred(state, '2026-12-24T01:18:00Z', SP500=[(PRIOR, 7001.5), ('2026-12-22', 7000)], DEXKOUS=[('2026-12-18', 1341.06)])
    receipt(state, '2026-12-23T23:28:00Z', 'SP500', PRIOR, 7001.5)
    packet(state, SAMSUNG, 3)
    packet(state, OCI, 0)
    rebuilt(state, (OCI, '2026-12-22', '2026-12-21', 0, None), (HYNIX, '2026-12-22', '2026-12-21', 4, None))
    write(state/'prism-r5'/OCI/DAY/'plan.json', dict(policy='r5', ticker=OCI, date=DAY, reason='근거'))
    write(state/'prism-r5'/OCI/DAY/'h/answer.json', dict(answer=1))
    write(state/'prism-agent-db1/paper/sessions'/DAY/'plan.json', dict(date=DAY))
    write(state/'prism-watchlist'/SAMSUNG/'forward/morning'/DAY/'plan.json', dict(ticker=SAMSUNG, date=DAY))
    write(state/'prism-watchlist'/SAMSUNG/'forward/supplements'/PRIOR/'plan.json', dict(ticker=SAMSUNG, date=PRIOR))
    return state


def read(state, query):
    with closing(sqlite3.connect(state/g.FILE)) as db:
        return db.execute(query).fetchall()


def test_every_source_is_copied_with_its_time_and_the_time_of_storing(state):
    assert g.sync(state, AT) == 0
    assert read(state, 'SELECT series,day,source,value,unit,received FROM series ORDER BY 1,2,3') == [
        ('DEXKOUS', '2026-12-18', 'FRED', 1341.06, 'KRW/USD', '2026-12-24T01:18:00.000000+00:00'),
        ('KOSPI', '2026-12-21', 'KIS', 4900.5, 'pt', '2026-12-22T10:15:12.818885+00:00'),
        ('KOSPI', PRIOR, 'KIS', 5000.5, 'pt', g.written(state/'prism-kis-titles'/DAY/(SAMSUNG+'.json'))),
        ('SP500', '2026-12-22', 'FRED', 7000, 'pt', '2026-12-24T01:18:00.000000+00:00'),
        ('SP500', PRIOR, 'FRED', 7001.5, 'pt', '2026-12-24T01:18:00.000000+00:00'),
        ('SP500', PRIOR, 'KIS', 7001.5, 'pt', '2026-12-23T23:28:00.000000+00:00')]
    assert read(state, 'SELECT symbol,id,title,day,published,source,origin FROM news ORDER BY id')[0] == (
        SAMSUNG, '0', '제목 0', DAY, PRIOR+'T01:00:00.000000+00:00', 'KIS', 'live')
    # An empty list proves a day without news only where the query is known to have been answered.
    assert read(state, 'SELECT symbol,day,origin,titles,answered,flow_day,foreign_qty,institution_qty FROM packets ORDER BY 1,2') == [
        (SAMSUNG, DAY, 'live', 3, 1, PRIOR, 1, None), (OCI, '2026-12-22', 'rebuilt', 0, 1, '2026-12-21', 1, 2),
        (OCI, DAY, 'live', 0, 0, PRIOR, 1, None)]
    assert read(state, 'SELECT symbol,day,policy,kind FROM decisions ORDER BY 1,2,3,4') == [
        (SAMSUNG, PRIOR, 'supplement', 'plan'), (SAMSUNG, DAY, 'morning', 'plan'),
        (OCI, DAY, 'morning', 'plan'), (OCI, DAY, 'r5', 'h.answer'), (OCI, DAY, 'r5', 'plan')]
    for body, hash, file in read(state, 'SELECT body,hash,file FROM decisions'):
        assert body.encode() == (state/file).read_bytes() and hash == hashlib.sha256(body.encode()).hexdigest()
    assert {seen for table in ('series', 'news', 'packets', 'decisions') for seen, in read(state, 'SELECT seen FROM '+table)} == {AT}
    assert (state/g.FILE).stat().st_mode & 0o077 == 0


def test_titles_of_a_sealed_period_are_left_out(state, capsys):
    g.sync(state, AT)
    assert not read(state, f"SELECT * FROM news WHERE symbol='{HYNIX}'") and not read(state, f"SELECT * FROM packets WHERE symbol='{HYNIX}'")
    assert 'sealed packets left out 1' in capsys.readouterr().out


def test_a_repeated_run_adds_nothing_and_a_changed_value_is_a_new_revision(state):
    assert g.sync(state, AT) == g.sync(state, AT) == 0
    assert read(state, 'SELECT series,news,packets,decisions FROM runs') == [(6, 3, 3, 5), (0, 0, 0, 0)]
    fred(state, '2026-12-25T01:18:00Z', SP500=[(PRIOR, 7002.5), ('2026-12-22', 7000)])
    write(state/'prism-r5'/OCI/DAY/'plan.json', dict(policy='r5', ticker=OCI, date=DAY, reason='고침'))
    body = titles(3)
    body[0]['title'] = '고친 제목'
    write(state/'prism-kis-titles'/DAY/(SAMSUNG+'.json'), kis_titles.packet(SAMSUNG, DAY, PRIOR, body, 5000.5, (1, None), live=True))
    assert g.sync(state) == g.sync(state) == 0
    assert read(state, 'SELECT series,news,packets,decisions FROM runs')[2:] == [(1, 1, 1, 1), (0, 0, 0, 0)]
    assert read(state, f"SELECT revision,value FROM series WHERE series='SP500' AND source='FRED' AND day='{PRIOR}'") == [(1, 7001.5), (2, 7002.5)]
    assert len(read(state, "SELECT 1 FROM news WHERE id='0'")) == 2
    assert [json.loads(body)['reason'] for body, in read(state, "SELECT body FROM decisions WHERE policy='r5' AND kind='plan' ORDER BY revision")] == ['근거', '고침']


def test_a_recorded_answer_makes_an_empty_packet_a_day_without_news(state):
    query = f"SELECT revision,titles,answered FROM packets WHERE symbol='{OCI}' AND day='{DAY}'"
    g.sync(state, AT)                                       # A day without the record, as before this record existed.
    answered(state, **{OCI: 'hash of another packet'})
    g.sync(state, AT)
    assert read(state, query) == [(1, 0, 0)]
    answered(state, **{OCI: json.loads((state/'prism-kis-titles'/DAY/(OCI+'.json')).read_bytes())['inputHash']})
    assert g.sync(state, AT) == g.sync(state, AT) == 0      # The packet is the same. Only the answer is new.
    assert read(state, query) == [(1, 0, 0), (2, 0, 1)]
    assert read(state, 'SELECT packets,news FROM runs') == [(3, 3), (0, 0), (1, 0), (0, 0)]


def test_the_record_written_by_the_daily_job_is_understood(state):
    def kis(client, api, tr, params):
        if params['FID_INPUT_ISCD'] == '005850':
            raise TimeoutError
        return dict(output=[], output2=[])

    at = datetime(2026, 12, 28, 8, 33, 5, tzinfo=kis_titles.KST)
    assert kis_titles.daily(state/'prism-kis-titles', DAY, SimpleNamespace(token='x'), kis, lambda: at, lambda _: None) == 1
    assert g.sync(state, AT) == 0
    assert read(state, "SELECT symbol,titles,answered FROM packets WHERE day='2026-12-28' ORDER BY symbol") == [
        (HYNIX, 0, 1), ('005850', 0, 0), (SAMSUNG, 0, 1), ('009830', 0, 1), (OCI, 0, 1), ('012330', 0, 1)]


def test_old_receipts_read_again_never_bring_an_old_value_back(state):
    receipt(state, '2026-12-24T09:36:00Z', 'SP500', PRIOR, 7003.5)
    g.sync(state, AT)
    g.sync(state, AT)
    query = f"SELECT revision,value FROM series WHERE series='SP500' AND source='KIS' AND day='{PRIOR}'"
    assert read(state, query) == [(1, 7001.5), (2, 7003.5)]
    receipt(state, '2026-12-24T10:36:00Z', 'SP500', PRIOR, 7001.5)          # The provider took the correction back.
    g.sync(state, AT)
    g.sync(state, AT)
    assert read(state, query) == [(1, 7001.5), (2, 7003.5), (3, 7001.5)]


@pytest.mark.parametrize('name,text', [
    ('prism-display-fred/history.json', '{'), ('prism-display-fred/history.json', None),
    ('prism-display-fred/index-receipts/bad.json', '{"snapshot":{"series":{}},"collected":{"SP500":[{"date":"2026-12-23","value":NaN,'
     '"source":"KIS","received":"2026-12-23T23:28:00Z"}]}}'),
    (f'prism-kis-titles/{DAY}/{SAMSUNG}.json', '{"inputHash":"0"}'),
    (f'prism-kis-titles/answered/{DAY}.json', '{"day":"2026-12-24","answered":[]}'), (f'prism-r5/{OCI}/{DAY}/plan.json', '{"date":"2026-12-22"}'),
    (f'prism-r5/{OCI}/{DAY}/plan.json', '[]'), ('prism-swing-news-reconstructed/reconstructed.sqlite3', 'broken')])
def test_a_bad_source_is_named_and_the_others_are_stored(state, capsys, name, text):
    if text is None:
        (state/name).unlink()
    else:
        (state/name).parent.mkdir(exist_ok=True)
        (state/name).write_text(text)
    assert g.sync(state, AT) == 1
    assert capsys.readouterr().err.count('UNREADABLE') == 1
    (result, *counts), = read(state, 'SELECT result,series,news,packets,decisions FROM runs')
    assert result == 'DAMAGED_INPUT' and sum(counts) >= 10


def test_an_interrupted_run_leaves_nothing_and_the_next_one_is_complete(state, monkeypatch):
    original = g.add

    def broken(db, table, *args):
        if table == 'decisions':
            raise KeyboardInterrupt
        return original(db, table, *args)

    monkeypatch.setattr(g, 'add', broken)
    with pytest.raises(KeyboardInterrupt):
        g.sync(state, AT)
    assert not read(state, 'SELECT 1 FROM series') and not read(state, 'SELECT 1 FROM news') and not read(state, 'SELECT 1 FROM runs')
    monkeypatch.undo()
    assert g.sync(state, AT) == 0 and read(state, 'SELECT series,news,packets,decisions FROM runs') == [(6, 3, 3, 5)]


def test_a_second_run_at_the_same_time_stops(state):
    g.sync(state, AT)
    with open((state/g.FILE).with_name('sync.lock'), 'a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX)
        run = subprocess.run([sys.executable, '-B', '-m', 'tools.db1_gather', 'sync', '--state', state], capture_output=True, text=True)
    assert run.returncode == 2 and 'ALREADY_RUNNING' in run.stderr
    assert len(read(state, 'SELECT 1 FROM runs')) == 1


def test_it_needs_db1_and_starts_with_what_exists(tmp_path, state, capsys):
    with pytest.raises(g.Stopped, match='DB1_NOT_IN_USE'):
        g.sync(tmp_path/'empty')
    assert not (tmp_path/'empty').exists()
    assert g.status(state) == 0 and 'NOT_STARTED' in capsys.readouterr().out
    g.sync(state, AT)
    assert g.status(state) == 0
    out = capsys.readouterr().out
    assert 'series SP500 KIS 1 2026-12-23 2026-12-23' in out and '7001' not in out
    (state/g.FILE).write_bytes(b'')
    with closing(sqlite3.connect(state/g.FILE)) as db:
        db.execute('CREATE TABLE other(x)')
    with pytest.raises(g.Stopped, match='INVALID_STORE'):
        g.sync(state, AT)


def test_the_sources_stay_untouched(state):
    def snapshot():
        return {f: (f.read_bytes(), f.stat().st_mtime_ns) for f in state.rglob('*') if f.is_file() and 'stores' not in f.parts}

    before = snapshot()
    g.sync(state, AT)
    assert snapshot() == before


def test_all_stores_fit_into_one_connection():
    assert len(db1.STORES)+len(db1.FIXED)+len(db1.BORN) <= 10       # SQLite attaches no more without a special build.
