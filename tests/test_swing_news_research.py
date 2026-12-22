import sqlite3

import pytest

from research.swing_news import kis_probe, store


@pytest.fixture
def db():
    conn = sqlite3.connect(':memory:')
    store.init(conn)
    yield conn
    conn.close()


def test_probe_reserves_first_excludes_cutoff_and_blocks_repeat(db):
    row = dict(data_dt='20261218', data_tm='083959', cntt_usiq_srno='X', iscd1='010060',
               hts_pbnt_titl_cntt='headline')

    def response():
        assert not db.in_transaction
        assert db.execute('SELECT count(*) FROM requests').fetchone()[0] == 1
        return dict(rt_cd='0', output=[row, row, dict(row, data_tm='084000'), dict(row, data_tm='')])

    result = kis_probe.probe(db, response)
    assert result['accepted'] == result['future'] == result['duplicate'] == result['invalid'] == 1
    with pytest.raises(sqlite3.IntegrityError):
        kis_probe.probe(db, response)
    assert db.execute('SELECT origin,decision_eligible FROM evidence').fetchall() == [('reconstructed', 0)]


def test_failed_probe_never_retries(db):
    result = kis_probe.probe(db, lambda: (_ for _ in ()).throw(TimeoutError()))
    assert result['status'] == 'FAILED'
    with pytest.raises(sqlite3.IntegrityError):
        kis_probe.probe(db, lambda: pytest.fail('unexpected retry'))


def test_eligibility_filter_before_decode(tmp_path):
    import json
    from research.swing_news.history import eligible_days
    path = tmp_path/'archive.sqlite3'
    conn = sqlite3.connect(path)
    conn.executescript('''CREATE TABLE db1_config(calendar);
        CREATE TABLE db1_bars(symbol,interval,basis,origin,start,ohlcv,confirmed,available);''')
    sessions = ['2025-12-19', '2025-12-22', '2026-07-08', '2026-07-10', '2026-07-13']
    cfg = dict(minute_research=1, symbols=store.CODES, sessions=[dict(date=d) for d in sessions])
    conn.execute('INSERT INTO db1_config VALUES(?)', (json.dumps(cfg),))

    def insert(code, unit, day, values):
        conn.execute("INSERT INTO db1_bars VALUES(?,?,'unadjusted','receipt',?,?,1,1)",
                     (code, unit, day+'T00:00', values))
    for code in store.CODES:
        insert(code, '1d', '2025-12-19', '{"close":"100"}')
        insert(code, '1m', '2025-12-22', '{"low":"94"}' if code == '010060' else '{"low":"95"}')
        insert(code, '1m', '2026-07-13', 'sealed')
    insert('005930', '1m', '2026-07-10', 'seen')
    conn.commit()
    conn.close()
    assert eligible_days(path) == {'2025-12-22': ['010060']}


def test_no_quota_no_cost_and_snapshot_boundary(db):
    from datetime import datetime, timezone
    from research.swing_news import snapshot
    now = datetime(2026, 12, 22, tzinfo=timezone.utc)
    day = '2026-04-01'
    kwargs = dict(db=db, day=day, eligible={day: ['010060']}, now=now)
    for quota in [{}, dict(verified=True, used=50, remaining=0), dict(verified=True, used=31, remaining=18)]:
        with pytest.raises(ValueError, match='QUOTA_UNVERIFIED'):
            snapshot.pilot(**kwargs, quota=quota, send_once=lambda d: pytest.fail('no quota'))
    with pytest.raises(ValueError, match='OUTSIDE_SNAPSHOT_WINDOW'):
        snapshot.payload('2025-12-22', now)

    def send(data):
        assert len(data['query']) == 5 and data['max_results'] == 20
        assert data['snapshot_as_of'] == '2026-03-31T23:40:00Z'
        assert not db.in_transaction
        assert db.execute('SELECT count(*) FROM requests').fetchone()[0] == 1
        one = dict(url='https://example.org/n', title='삼성전자 공시', date='2026-03-31T23:39:00Z')
        return dict(results=[one, one, dict(one, date='2026-03-31T23:40:00Z')]), {
            'x-ratelimit-limit': '50', 'x-ratelimit-remaining': '17'}
    valid = dict(verified=True, used=32, remaining=18)
    answer = snapshot.pilot(**kwargs, quota=valid, send_once=send)
    assert answer['status'] == 'STOP_LOW_QUALITY' and answer['accepted'] == 1
    with pytest.raises(ValueError, match='PILOT_ALREADY_RESERVED'):
        snapshot.pilot(**kwargs, quota=valid, send_once=send)


def test_dart_fred_and_unverified_date():
    from research.swing_news import history, snapshot
    days = ['2026-04-03', '2026-04-06']
    assert history.dart_available(days[0], None, days).isoformat() == '2026-04-06T00:00:00+09:00'
    assert history.dart_available(days[1], None, days) is None
    assert history.dart_available(days[1], '2026-04-06T09:00:00+09:00', days) > store.before_open(days[1])
    from mi_service.dbv1.core import Fault
    with pytest.raises(Fault):
        history.fred_value({}, days[1], store.utc())
    quality, records = snapshot.quality(days[1], [dict(url='https://example.org', title='공시', date=days[1])])
    assert quality['status'] == 'STOP_LOW_QUALITY' and not records


def test_no_outcome_leakage_and_masking(db):
    from research.swing_news import contrast
    code, day = '010060', '2026-04-01'
    history = [dict(date='2026-03-30', close=100), dict(date='2026-03-31', close=110)]
    assert contrast.packet(db, code, day, history)['status'] == 'INPUT_UNAVAILABLE'
    store.reserve(db, 'test', day, {})
    store.finish(db, 'test', day, {}, {}, [('a', store.before_open('2026-03-31'), 'OCI홀딩스 010060 공시', {})])
    pair = contrast.packet(db, code, day, history)
    assert pair['arms']['maskedPriceNews'] == {'index': [100, 110], 'headlines': ['■ ■ 공시']}
    assert 'headlines' not in pair['arms']['price']
    with pytest.raises(ValueError, match='INVALID_PRICE_HISTORY'):
        contrast.packet(db, code, day, history+[dict(date=day, close=80)])
    row = dict(key=pair['key'], price='ALLOW', priceNews='WAIT', maskedPrice='ALLOW', maskedPriceNews='ALLOW')
    assert contrast.paired([row])['newsChanges'] == 1
    with pytest.raises(ValueError, match='DUPLICATE_PAIR'):
        contrast.paired([row, row])


def test_snapshot_failure_blocks_changed_date_and_future_is_rejected(db):
    from datetime import datetime, timezone
    from research.swing_news import snapshot
    now = datetime(2026, 12, 22, tzinfo=timezone.utc)
    calls = []

    def timeout(data):
        calls.append(data)
        raise TimeoutError

    days = {'2026-04-01': ['010060'], '2026-04-02': ['010060'], '2026-07-09': ['005930']}
    opts = dict(db=db, eligible=days, quota=dict(verified=True, used=49, remaining=1), now=now, send_once=timeout)
    with pytest.raises(ValueError, match='OUTSIDE_DEVELOPMENT'):
        snapshot.pilot(day='2026-07-09', **opts)
    with pytest.raises(ValueError, match='NO_DIP'):
        snapshot.pilot(day='2026-04-03', **opts)
    assert snapshot.pilot(day='2026-04-01', **opts)['status'] == 'STOP_FAILED'
    with pytest.raises(ValueError, match='PILOT_ALREADY_RESERVED'):
        snapshot.pilot(day='2026-04-02', **opts)
    assert len(calls) == 1


def test_audit_is_never_current_authority(tmp_path):
    from hashlib import sha256
    import json
    from research.swing_news.snapshot import audit
    authority = tmp_path/'spend.sqlite'
    assert not audit(tmp_path, authority)['approved']
    for stem in ['request', 'response']:
        (tmp_path/(stem+'.json')).write_bytes(b'{}')
    sig = sha256(b'{}').hexdigest()
    (tmp_path/'reservation.json').write_text(json.dumps(dict(request_sha256=sig)))
    headers = {'x-ratelimit-limit': '50', 'x-ratelimit-used': '32', 'x-ratelimit-remaining': '18'}
    receipt = dict(response_sha256=sig, received_at=store.utc(), quota_headers=headers)
    (tmp_path/'receipt.json').write_text(json.dumps(receipt))
    row = audit(tmp_path, authority)
    assert row['historicalRemaining'] == 18 and row['remainingNow'] is None
    assert row['reason'] == 'SHARED_LEDGER_MISSING'
    (tmp_path/'request.json').write_bytes(b'altered')
    assert audit(tmp_path, authority)['reason'] == 'PRIOR_RECEIPT_MISMATCH'


def test_operator_probe_is_bounded_and_uses_actual_provider_count(db, monkeypatch):
    from datetime import datetime, timezone
    from research.swing_news import reference_probe as p
    now = datetime(2026,12,22,tzinfo=timezone.utc)
    receipt = dict(reason='SHARED_LEDGER_MISSING', historicalLimit=50, historicalUsed=32,
                   historicalRemaining=18, lastObserved='2026-12-14T01:00:00+00:00')
    monkeypatch.setattr(p.s, 'audit', lambda: receipt)
    monkeypatch.setattr(p.s, 'reference_candidate', lambda _: dict(day=p.DAY, ticker='010060'))

    def send(data):
        assert data['snapshot_as_of'] == '2026-09-13T23:40:00Z'
        assert not db.in_transaction and db.execute('SELECT count(*) FROM requests').fetchone()[0] == 1
        return {'results': []}, {'x-ratelimit-remaining': '14', 'x-ratelimit-used': '36', 'x-ratelimit-limit': '50'}

    answer = p.probe(db, now, send)
    assert answer['remaining'] == 14 and answer['status'] == 'STOP_LOW_QUALITY'
    with pytest.raises(ValueError, match='PILOT_ALREADY_RESERVED'):
        p.probe(db, now, send)


@pytest.mark.parametrize('change', [dict(historicalRemaining=0, historicalUsed=50),
                                    dict(historicalRemaining=19), dict(reason='ACCOUNT_USAGE_UNVERIFIED'),
                                    dict(lastObserved='2026-11-30T00:00:00+00:00')])
def test_probe_stops_before_spend(db, monkeypatch, change):
    from datetime import datetime, timezone
    from research.swing_news import reference_probe as p
    receipt = dict(reason='SHARED_LEDGER_MISSING', historicalLimit=50, historicalUsed=32,
                   historicalRemaining=18, lastObserved='2026-12-14T01:00:00+00:00')
    monkeypatch.setattr(p.s, 'audit', lambda: {**receipt, **change})
    with pytest.raises(ValueError, match='NO_PROBE_BUDGET'):
        p.probe(db, datetime(2026,12,22,tzinfo=timezone.utc), lambda _: pytest.fail('no call'))
