"""Costed diagnostic signals for registered KRX symbols, using closed local bars only."""
from dataclasses import asdict

from mi_service.store import decode, local_day
from swing_insight.simulator import ReplayPolicy, replay_ticker
from swing_insight.watchlist import WatchItem
from tools.pointb_local import save

POLICY = ReplayPolicy(45, 2, 3, 5, 3, 10, 20, 10)


def daily_replay(ticker, calendar, rows):
    """Use the existing diagnostic policy. Do not infer a market regime or populate gaps."""
    days = calendar[-121:]
    observed = [day for day in days if day in rows]
    result = dict(version=1, ticker=ticker, decisionEligible=False, mode='DAILY_RSI_RESEARCH',
                  policy=asdict(POLICY), days=len(observed), status='INSUFFICIENT')
    # 30 prior closes, a signal session and at least one possible next open.
    if len(observed) < 32:
        return result
    if observed != days[-len(observed):]:
        return dict(result, status='GAP')
    stock = {day:rows[day] for day in observed}
    replay = replay_ticker(item=WatchItem(ticker,ticker,'',(),()), stock=stock, index=None,
                           start=observed[30], end=observed[-1], policy=POLICY,
                           price_only=True, assume_uptrend=True)
    return dict(result, status='COMPLETE', start=observed[30], end=observed[-1],
                trades=replay['trades'], position=replay['open_position'],
                bars=[[day,*(float(stock[day][k]) for k in ('open','high','low','close'))]
                      for day in observed])


def publish(store, folder, ticker, report):
    """Called under watch-prices.lock. Bind replay to exactly the published price vintage."""
    from tools.watch_prices import prices, daily_due
    if (folder.is_symlink() or report['symbol']!=ticker or report.get('decisionEligible') is not False
            or report.get('status') not in ('READY','PARTIAL') or report.get('lastAttempt',{}).get('status')=='ERROR'):
        raise ValueError('UNVERIFIED_PRICE_PUBLICATION')
    at=report['as_of']
    dates=[s.date for s in daily_due(store,at)[-121:]]
    bars=prices(store,ticker,'1d',at)
    rows={local_day(bar['end']):decode(bar['ohlcv']) for bar in bars}
    if (len(rows)!=len(bars) or len(rows)!=report['daily']['count'] or
            max(rows,default=None)!=report['daily']['through'] or dates[-1]!=report['daily']['expected']):
        raise ValueError('PRICE_PUBLICATION_MISMATCH')
    result=daily_replay(ticker,dates,rows)
    save(folder/'daily-replay.json',dict(result,as_of=at))
    return result['status']
