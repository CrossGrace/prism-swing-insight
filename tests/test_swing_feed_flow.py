from contextlib import closing
from datetime import datetime
import sqlite3

import pytest

from tools import swing_feed_flow as f

OCI = '010060'
SESSION = dict(date='2026-12-23', open='09:00', close='15:30')


def at(clock, day='2026-12-23'):
    return datetime.fromisoformat(f'{day}T{clock}:00+09:00')


def rounds(*rows):
    names = ('bsop_hour_gb', 'frgn_fake_ntby_qty', 'orgn_fake_ntby_qty', 'sum_fake_ntby_qty')
    return [dict(zip(names, row)) for row in rows]


def investor(day, foreign='100', **more):
    return dict(stck_bsop_date=day, stck_clpr='164300', frgn_ntby_qty=foreign, orgn_ntby_qty='-40', prsn_ntby_qty='',
                frgn_shnu_vol='1000', frgn_shnu_tr_pbmn='164', frgn_ntby_tr_pbmn='16', orgn_ntby_tr_pbmn='-7', **more)


def program(sold='300', bought='100', net='-200', **more):
    return dict(whol_smtn_seln_vol=sold, whol_smtn_shnu_vol=bought, whol_smtn_ntby_qty=net,
                whol_smtn_seln_tr_pbmn='49290000', whol_smtn_shnu_tr_pbmn='16430000',
                whol_smtn_ntby_tr_pbmn='-32860000', **more)


@pytest.fixture
def store(tmp_path):
    return f.Store(tmp_path/'flows.sqlite3')


def run(store, clock, answers, session=SESSION, codes=(OCI,)):
    calls = []

    def fetch(api, tr, output, **params):
        calls.append((tr, params))
        answer = answers.get(tr, [])
        if isinstance(answer, Exception):
            raise answer
        return answer
    failed = f.collect(fetch, store, codes, lambda: clock, lambda now: ('2026-12-22', session, '2026-12-24'))
    return failed, calls


def rows(store, sql='SELECT series,business_date,date_basis,slot,observed_at,figures FROM observations'):
    with closing(sqlite3.connect(store.path)) as db:
        return db.execute(sql).fetchall()


def test_placeholder_zero_is_unknown(store):
    run(store, at('09:31'), dict(HHPTJ04160200=rounds(('1', '1200', '0', '1200'))))
    assert store.latest(OCI, 'investor_estimate', '2026-12-23') == {
        '1': dict(foreignQty=1200, institutionQty=None, combinedQty=None)}
    assert rows(store)[0][:4] == ('investor_estimate', '2026-12-23', 'derived', '1')


@pytest.mark.parametrize('answer', [
    [], rounds(('1', '0', '0', '0')), rounds(('1', '', '', '')),
    rounds(('1', '50', '0', '50'), ('5', '900', '80', '980')),       # the 14:30 round at 09:31 is yesterday's
])
def test_unpublished_estimate_stores_nothing(store, answer):
    failed, _ = run(store, at('09:31'), dict(HHPTJ04160200=answer))
    assert failed == 0 and rows(store) == []


def test_yesterdays_rounds_are_not_todays(store):
    full = rounds(('1', '50', '0', '50'), ('2', '60', '7', '67'), ('5', '900', '80', '980'))
    run(store, at('15:00', '2026-12-22'), dict(HHPTJ04160200=full))
    with closing(sqlite3.connect(store.path)) as db, db:
        db.execute("UPDATE observations SET business_date='2026-12-22'")
    run(store, at('14:31'), dict(HHPTJ04160200=full))
    assert store.latest(OCI, 'investor_estimate', '2026-12-23') == {}
    run(store, at('14:40'), dict(HHPTJ04160200=rounds(('1', '51', '0', '51'))))
    assert store.latest(OCI, 'investor_estimate', '2026-12-23')['1']['foreignQty'] == 51


def test_revised_estimate_keeps_both_observations(store):
    run(store, at('10:01'), dict(HHPTJ04160200=rounds(('2', '100', '30', '130'))))
    run(store, at('10:10'), dict(HHPTJ04160200=rounds(('2', '100', '0', '100'))))
    seen = rows(store)
    assert [row[4][11:16] for row in seen] == ['10:01', '10:10']
    # From the second round on, a single 0 beside a real figure is a figure.
    assert store.latest(OCI, 'investor_estimate', '2026-12-23')['2'] == dict(
        foreignQty=100, institutionQty=0, combinedQty=100)


def test_market_closed_asks_nothing(store):
    assert run(store, at('10:00'), {}, session=None) == (0, [])


def test_late_opening_moves_the_first_round(store):
    late = dict(SESSION, open='10:00')
    answer = dict(HHPTJ04160200=rounds(('1', '5', '0', '5')))
    assert all(tr != 'HHPTJ04160200' for tr, _ in run(store, at('09:40'), answer, late)[1])
    run(store, at('10:05'), answer, late)
    assert '1' in store.latest(OCI, 'investor_estimate', '2026-12-23')


def test_daily_figures_and_empty_row_for_today(store):
    answers = dict(FHPTJ04160001=[investor('20261223', foreign='') | dict(orgn_ntby_qty='0'),
                                  investor('20261222')],
                   FHPPG04650201=[program(stck_bsop_date='20261223', stck_clpr='164300')],
                   FHPPG04650101=[program(bsop_hour='153000', stck_prpr='164300')])
    failed, calls = run(store, at('15:41'), answers)
    assert failed == 0 and [tr for tr, _ in calls] == ['FHPTJ04160001', 'FHPPG04650201', 'FHPPG04650101']
    assert calls[0][1]['FID_INPUT_DATE_1'] == '20261223'
    assert store.latest(OCI, 'investor_daily', '2026-12-23') == {}
    day = store.latest(OCI, 'investor_daily', '2026-12-22')['']
    # 1,000 shares for "164" at 164,300 won means millions of won.
    assert (day['foreignQty'], day['foreignAmount'], day['individualQty']) == (100, 16_000_000, None)
    assert store.latest(OCI, 'program_daily', '2026-12-23')['']['netAmount'] == -32860000
    assert {row[2] for row in rows(store) if row[0].endswith('daily')} == {'broker'}


def test_morning_run_rechecks_the_previous_day_only(store):
    _, calls = run(store, at('07:30'), {})
    assert [(tr, params['FID_INPUT_DATE_1']) for tr, params in calls] == [
        ('FHPTJ04160001', '20261222'), ('FHPPG04650201', '20261222')]


def test_intraday_program_of_the_previous_session_is_refused(store):
    answers = dict(FHPPG04650101=[program(bsop_hour='093000', stck_prpr='164300'),
                                  program(bsop_hour='153000', stck_prpr='164300')])
    assert run(store, at('09:31'), answers)[0] == 0
    assert rows(store) == []


def test_series_never_mix_and_unknown_series_is_refused(store):
    run(store, at('11:30'), dict(HHPTJ04160200=rounds(('3', '10', '20', '30'))))
    run(store, at('15:41'), dict(FHPTJ04160001=[investor('20261223')]))
    assert '3' not in store.latest(OCI, 'investor_daily', '2026-12-23')
    assert '' not in store.latest(OCI, 'investor_estimate', '2026-12-23')
    with pytest.raises(sqlite3.IntegrityError):
        store.add(OCI, 'investor_all', [('2026-12-23', '', {})], at('11:30'), 'derived')


def test_one_failure_does_not_stop_the_rest(store, capsys):
    def fetch(api, tr, output, **params):
        if params.get('FID_INPUT_ISCD') == '005930':
            raise f.h.KISHTTPError(500, 'EGW00300')
        if tr == 'FHPPG04650101':
            raise KeyError('secret payload')
        return rounds(('1', '10', '0', '10'))
    failed = f.collect(fetch, store, ['005930', OCI], lambda: at('09:31'),
                       lambda now: ('2026-12-22', SESSION, '2026-12-24'))
    assert failed == 2 and '1' in store.latest(OCI, 'investor_estimate', '2026-12-23')
    out = capsys.readouterr().out
    assert 'refused EGW00300' in out and 'secret' not in out


def test_refuses_another_database(tmp_path):
    path = tmp_path/'mi.sqlite3'
    with closing(sqlite3.connect(path)) as db:
        db.execute('CREATE TABLE market(x)')
    with pytest.raises(ValueError):
        f.Store(path)
    with closing(sqlite3.connect(path)) as db:
        assert [row[0] for row in db.execute('SELECT name FROM sqlite_master')] == ['market']


def test_unclear_unit_leaves_the_amount_unknown():
    figures = f.program_figures(program() | dict(whol_smtn_seln_tr_pbmn='3'), '164300')
    assert figures['netAmount'] is None and figures['netQty'] == -200
    assert f.program_figures(program(net='200'), '164300') is None
