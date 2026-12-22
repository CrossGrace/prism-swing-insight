"""Exercise the exact DRY_RUN adapter with an isolated quote feed and no network."""
import json
import socket
import subprocess

from research.swing.practice import replay, visible


def test_practice_tape_and_no_future_signal(monkeypatch):
    def offline(*args, **kwargs):
        raise AssertionError('unexpected network')

    monkeypatch.setattr(socket.socket, 'connect', offline)
    row = dict(date='2026-12-23', sessionStartMinute=540, continuousLast=919, priorCompleteClose=100000,
               ids=['PRICE'], signals=[dict(at=600, status='MISSING')], answer=dict(
                   risk='LOW', action='ALLOW', entryFactor=1, spacingFactor=1, weights=[35, 25, 10, 10, 10, 10, 0],
                   targetFactors=[1, 1, 1], rationale='example', warning='risk', evidence_ids=['PRICE'], links=[]),
               bars=[dict(minute=m, open=p, high=p, low=p, close=p, volume=1000)
                     for m, p in [(540, 100000), (599, 89000), (601, 89000), (919, 89000)]])
    assert not visible(row, 600)['signals']
    assert [b['minute'] for b in visible(row, 601)['bars']] == [540, 599]
    result, = replay([row], trace=True)
    assert result['opening']['book'] == 'DRY_RUN/r4'
    assert result['opening']['buys'][0]['limit'] == 90000
    assert result['buys'] == result['shares'] > 0

    assert result['fills'] and all(e['side'] == 'buy' for e in result['fills'])
    subprocess.run(['node', '--no-warnings', '--input-type=module', '-e', '''
        import { readFileSync } from 'node:fs';
        import { baseline, R4 } from './research/swing/core.mjs';
        import { quoteReplay, compare } from './research/swing/parity.mjs';
        const [day, observed] = JSON.parse(readFileSync(0));
        compare(quoteReplay([day], [baseline(day, R4, true)]), [observed]);
    '''], input=json.dumps([row, result]), text=True, check=True, timeout=20)
