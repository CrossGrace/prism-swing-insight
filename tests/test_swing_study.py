"""Exercise the exact DRY_RUN adapter with an isolated quote feed and no network."""
import socket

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
    result, = replay([row])
    assert result['opening']['book'] == 'DRY_RUN/r4'
    assert result['opening']['buys'][0]['limit'] == 90000
    assert result['buys'] == result['shares'] > 0
