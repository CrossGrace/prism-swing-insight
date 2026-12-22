"""Reviewed OCI corporate events. Trading hours come from the independent KRX calendar."""
from datetime import date
import json
from pathlib import Path


def load():
    data = json.loads(Path(__file__).with_suffix('.json').read_text())
    first, last = (date.fromisoformat(data[key]) for key in ('from', 'through'))
    if data['ticker'] != '010060' or last < first or not isinstance(data['noBuyDates'], dict):
        raise ValueError('events')
    for day, reason in data['noBuyDates'].items():
        if not first <= date.fromisoformat(day) <= last or not isinstance(reason, str) or not reason.strip():
            raise ValueError('event')
    return data


CALENDAR = load()


def review_due(sessions, day):
    through = CALENDAR['through']
    return day > through or sum(day < s.date <= through for s in sessions) <= 10
