"""Offline limit-price and unknown-cash regressions."""
from datetime import timedelta
from unittest.mock import Mock

import pytest

from tools import swing_live_kis as kis
from tools.swing_live_ledger import BUY
from test_swing_live_executor import market


def test_sixth_buy_uses_limit_without_changing_mark(monkeypatch):
    ids = {'CANO': 'fixture'}
    api = Mock(ids=ids)
    fetch = api.client._get_json        # KisBroker wraps it
    monkeypatch.setattr(kis.penny, 'Broker', lambda: api)
    monkeypatch.setattr(kis.h, 'inquiry_ids', lambda: ids)
    broker = kis.KisBroker(kis.h.OCI)
    broker.authorize = lambda: True
    totals = dict.fromkeys(('bfdy_buy_amt', 'bfdy_sll_amt', 'bfdy_tlex_amt', 'thdt_buy_amt',
                            'thdt_sll_amt', 'thdt_tlex_amt', 'tot_loan_amt', 'scts_evlu_amt'), '0')
    totals.update(dict.fromkeys(('tot_evlu_amt', 'dnca_tot_amt', 'nass_amt', 'nxdy_excc_amt',
                                 'prvs_rcdl_excc_amt'), '2850000'))
    prices = []

    def get(client, endpoint, tr, params):
        if tr == 'TTTC8434R':
            return dict(output1=[], output2=[totals])
        if tr == 'CTRP6548R':
            return dict(output2=dict(tot_asst_amt='2850000', tot_dncl_amt='2850000', crdt_fncg_amt='0',
                                     thdt_rcvb_amt='0', cma_auto_loan_amt='0'))
        if tr == 'FHKST01010100':
            return dict(output=dict(stck_shrn_iscd=kis.h.OCI, temp_stop_yn='N', stck_prpr='181700'))
        assert tr == 'TTTC8908R' and params['ORD_DVSN'] == '00'
        prices.append(int(params['ORD_UNPR']))
        return dict(output=dict(ord_psbl_cash='2850000', nrcvb_buy_amt='2850000',
                                nrcvb_buy_qty=str(2850000 // prices[-1])))

    monkeypatch.setattr(kis.h, 'kis', get)
    mark = broker.funds()
    assert (mark['price'], mark['maxQty']) == (181700, 15)
    broker._validate(BUY, 156600, 16)
    assert prices == [181700, 156600]
    assert broker.funds() == mark
    with pytest.raises(ValueError):
        broker._validate(BUY, 181700, 16)
    fetch.assert_not_called()


def test_missing_funds_block_without_false_reduction(market, monkeypatch):
    ex = market.start()
    with monkeypatch.context() as patch:
        patch.setattr(ex.broker, 'funds', Mock(side_effect=TimeoutError))
        ex.tick()
        assert ex.notes['funds'] == {'known': False}
        assert not ex.s.orders and 'reduced' not in ex.notes
        assert market.now < ex.after[BUY] <= market.now + timedelta(seconds=10)
        market.tick(ex, wait=1)
        ex.broker.funds.assert_called_once()
    market.tick(ex, wait=10)
    assert ex.notes['funds']['known'] and ex.s.open(BUY)


def test_confirmed_zero_is_a_real_reduction(market, monkeypatch):
    ex = market.start()
    monkeypatch.setattr(ex, 'power', lambda: 0)
    ex.tick()
    assert ex.notes['funds']['known'] and ex.notes['reduced']['affordable'] == 0
    assert ex.after[BUY] == market.now + timedelta(seconds=60)
    assert not ex.s.orders


def test_broker_cap_rechecked_before_intent_without_repeated_events(market, monkeypatch):
    from test_swing_live_executor import fake_live, R4
    ex, _ = fake_live(market, monkeypatch, R4)
    original = ex.broker.funds
    seen = []

    def capped(limit=None):
        data = original(limit)
        if limit is not None:
            seen.append(limit)
            data['maxQty'] = 0
        return data

    monkeypatch.setattr(ex.broker, 'funds', capped)
    ex.tick()
    market.tick(ex, wait=12)
    assert seen == [164300, 164300] and not ex.s.orders
    assert ex.ledger.path.read_text().count('"type":"quantity_cap"') == 1
