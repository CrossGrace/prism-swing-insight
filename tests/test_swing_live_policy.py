"""No-network checks against the existing R4 engine, including local stored answers when available."""
import json
from pathlib import Path
import shutil
import subprocess
from datetime import datetime

import pytest

from tools import swing_live_policy as policy
from tools.pointb_local import save


def test_stored_decision_cutoff(tmp_path, monkeypatch):
    at = datetime.fromisoformat('2026-12-23T10:00:00+09:00')
    session = dict(open='09:00', close='15:30')
    cfg = policy.Config()
    paper = policy.selected_paper
    monkeypatch.setattr(paper, 'HOME', tmp_path)
    monkeypatch.setattr(paper, 'opinion', lambda *a: None)
    assert policy.stored_decision(cfg,at,session) is None
    monkeypatch.setattr(paper, 'opinion', lambda *a: dict(priorClose=182600, answer={}, ids=['PRICE']))
    row = policy.stored_decision(cfg,at,session)
    row['signals'] = [dict(at=600,status='MISSING')]
    path = paper.folder(tmp_path,cfg.ticker)/'inputs/2026-12-23.json'
    save(path, dict(ticker=cfg.ticker,row=row,digest=policy.digest(row),asOf=at.isoformat()))
    assert not policy.stored_decision(cfg,at,session)['signals']
    assert policy.stored_decision(cfg,at.replace(minute=1),session)['signals'] == row['signals']
    with pytest.raises(ValueError):
        policy.stored_decision(cfg,at.replace(hour=9),session)


def test_cap_uses_only_available_debt_free_cash():
    funds = dict(equity=5000000, net=5000000, total=7000000, cash=6000000, nextCash=5000000, settlement=4000000,
                 settlementProof=dict(cash=6000000, nextCash=5000000, settlement=4000000, stock=1000000),
                 stock=1000000, loans=0, unpaid=0, credit=0, cmaLoan=0, price=150000, available=7000000,
                 noMargin=3000000, maxQty=20)
    def check(**changes):
        return policy.engine('capital', ticker=policy.Config.ticker, funds=dict(funds, **changes))
    assert check() == dict(blocked=None, limit=3000000)
    assert check(nextCash=150000)['blocked'] == 'BALANCE'
    assert check(nextCash=150000, settlementProof=dict(funds['settlementProof'], nextCash=150000)) == dict(
        blocked=None, limit=150000)
    assert check(loans=1)['blocked'] == 'DEBT'
    assert check(net=6000000)['blocked'] == 'BALANCE'
    with pytest.raises(subprocess.CalledProcessError):
        check(unpaid=None)


ARCHIVE = Path.home()/'.local/state/prism-agent-db1/pointb-20260911-1218'


@pytest.mark.skipif(not (ARCHIVE/'minutes.json').is_file(), reason='local OCI archive')
def test_66_stored_ladders():
    raw = json.loads((ARCHIVE/'minutes.json').read_bytes())['sessions']
    rows = []
    for (_, before), (day, bars) in zip(raw, raw[1:]):
        opinion = json.loads((ARCHIVE/'blind'/day/'answer.json').read_bytes())['answer']
        opened = int(bars[0][0][:2])*60
        rows.append(dict(date=day, priorCompleteClose=before[-1][4], sessionStartMinute=opened,
                         continuousLast=opened+379, signals=[], bars=[], answer=opinion, ids=['PRICE']))
    assert len(rows) == 66
    script = policy.ENGINE.split('const {op,...input}')[0]+"""
import {POINT_A} from './dashboard/swing/policy-lab/runtime/point-a.mjs';
import assert from 'node:assert/strict';
for (const row of JSON.parse(readFileSync(0,'utf8'))) {
  const seed={cash:POINT_A.initialCapital,shares:0,position:null};
  const expected=replayR4([row],true).account.book.pending.map(({stage,limit,qty})=>({stage,limit,qty}));
  assert.deepEqual(ask.ladder({row,seed}).buys,expected);
}
"""
    subprocess.run([shutil.which('node'), '--no-warnings','--input-type=module','-e',script],
                   input=json.dumps(rows).encode(),cwd=policy.REPO,check=True,timeout=15)
