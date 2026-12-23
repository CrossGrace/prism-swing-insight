"""Offline file contract from KIS frames through the practice ledger to the GUI."""
from datetime import datetime, timedelta
import json
from pathlib import Path
import shutil
import subprocess
import pytest

from tests.fixtures.swing_feed.frames import frame
from tools import swing_feed_protocol as stream, swing_feed_state as state
from tools import swing_live_executor as executor, swing_preflight as preflight
from tools.swing_live_policy import Config


def screen(config, at):
    script = """
      import {liveRun} from './server/handlers/live-run.mjs';
      import {liveView} from './dashboard/swing/gui/model.mjs';
      const [root,feed,at]=process.argv.slice(1);
      const now=Date.parse(at);
      const run=await liveRun({PRISM_LIVE_OCI_ROOT:root, PRISM_FEED_ROOT:feed},now);
      const view=liveView(run,now);
      console.log(JSON.stringify([run,view]));
    """
    return json.loads(subprocess.check_output(
        [shutil.which('node'), '--no-warnings', '--input-type=module', '-e', script,
         str(config.root), str(config.feed.parent), at.isoformat()],
        cwd=Path(__file__).resolve().parents[1], timeout=15))


def test_frame_to_practice_to_screen(tmp_path, monkeypatch):
    at = datetime.fromisoformat('2026-12-23T10:00:02+09:00')
    cfg = Config(root=tmp_path/'live', feed=tmp_path/'feed/latest.json')
    cfg.feed.parent.mkdir()
    day = at.date().isoformat()
    session = dict(date=day, open='09:00', close='15:30')
    market = state.Feed([cfg.ticker], at)
    market.connect(at)

    def publish(*frames):
        for raw in frames:
            tr, rows = stream.records(raw)
            for row in rows:
                market.apply(tr, row, at)
        state.save(cfg.feed, market.snapshot(at))

    def decide(*_):
        return dict(date=day, priorCompleteClose=182600, sessionStartMinute=540, continuousLast=919,
                    bars=[], signals=[], ids=['PRICE'], answer=dict(
                        risk='LOW', action='ALLOW', entryFactor=1, spacingFactor=1, weights=[35,25,10,10,10,10,0],
                        targetFactors=[1,1,1], rationale='example', warning='risk', evidence_ids=['PRICE'], links=[]))

    publish(frame(stream.PRICE), frame(stream.BOOK), frame(stream.STATUS))
    path = cfg.root/day/'preflight.json'
    checks = [dict(id=key, ok=True, reason='fixture') for key in preflight.IDS]
    executor.save(path, preflight.report(at, checks))
    assert preflight.decision(at, cfg.root) == 'NO_GO'  # a file alone does not authorize anything
    approved = at.isoformat()
    monkeypatch.setattr(preflight, 'read_approval', lambda *_: {'at': approved})
    monkeypatch.setattr(preflight.alert, 'channel', lambda: None)
    monkeypatch.setattr(preflight.alert, 'load', lambda: {})
    monkeypatch.setattr(preflight.alert, 'tested', lambda *_: True)
    assert preflight.decision(at, cfg.root) == 'GO'
    ex = executor.practice_executor(cfg, 7_000_000, lambda: at,
                                    calendar=lambda _: ('2026-12-22', session, None), decide=decide)
    ex.tick()
    run, view = screen(cfg, at)
    assert run['preflight']['decision'] == 'GO'
    assert run['status']['armed'] is False and view['mode']['kind'] == 'practice'
    assert len(run['status']['openOrders']) == 6 and view['quote']['current']
    assert not (path.parent/'arm.json').exists()

    at += timedelta(seconds=2)
    publish(frame(stream.PRICE, dict(STCK_CNTG_HOUR='100004', ASKP1='164300', ASKP_RSQN1='1',
                                    BIDP1='164200', ACML_VOL='1001')))
    ex.tick()
    run, view = screen(cfg, at)
    assert run['status']['position']['qty'] == 1 and run['status']['openOrders'][0]['filled'] == 1

    broken = preflight.report(at, checks)
    broken['checks'] = checks[:-1]
    executor.save(path, broken)
    assert preflight.decision(at, cfg.root) == 'NO_GO'
    market.disconnect()
    at += timedelta(seconds=65)
    publish()
    ex.tick()
    run, view = screen(cfg, at)
    assert run['preflight']['decision'] == 'NO_GO' and not view['quote']['current']
    assert run['status']['pnl']['unrealized'] is None
    assert not any(order['side'] == 'sell' for order in run['status']['openOrders'])
    assert not (path.parent/'arm.json').exists()


def test_no_cancellable_orders_is_not_evidence_of_no_exposure(monkeypatch):
    reader = object.__new__(preflight.KisReader)
    reader.client, reader.ids = object(), {}
    calls = []

    def inquiry(client, api, tr, params):
        calls.append(tr)
        if tr == 'TTTC0084R':
            return {'output': []}
        assert params['INQR_STRT_DT'] == params['INQR_END_DT'] == '20261223'
        assert params['SLL_BUY_DVSN_CD'] == params['CCLD_DVSN'] == '00'
        return {'output1': [dict(ord_gno_brno='1', odno='2', sll_buy_dvsn_cd='02', ord_tmd='095959',
                                 pdno=preflight.OCI, ord_dt='20261223', ord_qty='4', ord_unpr='2000',
                                 tot_ccld_qty='1', tot_ccld_amt='1999', rmn_qty='3', cncl_cfrm_qty='0',
                                 rjct_qty='0', ord_dvsn_cd='00', excg_id_dvsn_cd='KRX')]}

    monkeypatch.setattr(preflight.h, 'kis', inquiry)
    with pytest.raises(ValueError, match='order lists disagree'):
        reader.open_orders('2026-12-23')
    assert calls == ['TTTC0084R', 'TTTC0081R']
