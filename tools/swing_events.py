"""Reviewed corporate events of the live stocks. Trading hours come from the independent KRX calendar.

An approval records `noBuyDates`, so one more day there ends it. No approval records `laterNoBuyDates`: they only stop new buys.
"""
from datetime import date
import json
from pathlib import Path


def check(data):
    first, last = (date.fromisoformat(data[key]) for key in ('from', 'through'))
    for days in (data['noBuyDates'], data.get('laterNoBuyDates', {})):
        if last < first or not isinstance(days, dict):
            raise ValueError('events')
        for day, reason in days.items():
            if not first <= date.fromisoformat(day) <= last or not isinstance(reason, str) or not reason.strip():
                raise ValueError('event')
    return data


def load():
    data = check(json.loads(Path(__file__).with_suffix('.json').read_text()))
    if data['ticker'] != '010060':
        raise ValueError('events')
    return data


CALENDAR = load()


def reviewed(ticker):
    """The review of another stock under `stocks`: from, through and its own days without new buys.

    None when it is missing or damaged. Then this stock buys nothing, and OCI does not notice.
    """
    try:
        return check(CALENDAR['stocks'][ticker])
    except (KeyError, TypeError, ValueError):
        return None


def own_review(ticker):
    return ticker != CALENDAR['ticker'] and reviewed(ticker) or {}


def later_days(ticker):
    """{day: reason} without new buys that no approval knows: the common ones and those of this stock."""
    return {**own_review(ticker).get('laterNoBuyDates', {}), **CALENDAR.get('laterNoBuyDates', {})}


def no_buy_days(ticker):
    """{day: reason} of every day on which this stock buys nothing. A common reason comes before the stock's own."""
    return {**later_days(ticker), **own_review(ticker).get('noBuyDates', {}), **CALENDAR['noBuyDates']}


def review_due(sessions, day, tickers=()):
    """The last reviewed day once ten trading days or fewer are left, else None. The review that ends first counts."""
    through = min([CALENDAR['through'], *(own['through'] for own in map(reviewed, tickers) if own)])
    return through if day > through or sum(day < s.date <= through for s in sessions) <= 10 else None
