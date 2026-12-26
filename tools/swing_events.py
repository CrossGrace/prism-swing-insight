"""Reviewed corporate events of the live stocks. Trading hours come from the independent KRX calendar."""
from datetime import date
import json
from pathlib import Path


def check(data):
    first, last = (date.fromisoformat(data[key]) for key in ('from', 'through'))
    if last < first or not isinstance(data['noBuyDates'], dict):
        raise ValueError('events')
    for day, reason in data['noBuyDates'].items():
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
    """The review of another stock under `stocks`: from, through and its own noBuyDates.

    None when it is missing or damaged. Then this stock buys nothing, and OCI does not notice.
    """
    try:
        return check(CALENDAR['stocks'][ticker])
    except (KeyError, TypeError, ValueError):
        return None


def review_due(sessions, day, tickers=()):
    """The last reviewed day once ten trading days or fewer are left, else None. The review that ends first counts."""
    through = min([CALENDAR['through'], *(own['through'] for own in map(reviewed, tickers) if own)])
    return through if day > through or sum(day < s.date <= through for s in sessions) <= 10 else None
