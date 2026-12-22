"""Prepare paired, retrospective analyst inputs. No model, news scoring or trading."""
from datetime import datetime
import math
import re

from .history import development_day
from .store import before_open, digest

ARMS = ('price', 'priceNews', 'maskedPrice', 'maskedPriceNews')
MASK = re.compile(r'OCI(?:홀딩스)?|에스엘|삼성전자|010060|005850|005930|\d{4}[./-]\d{1,2}[./-]\d{1,2}', re.I)


def packet(db, code, day, history):
    """Use only the previous closes. Do not reveal the dip which selected this retrospective sample."""
    development_day(day, code)
    dates = [row['date'] for row in history]
    if len(history) < 2 or dates != sorted(set(dates)) or dates[-1] >= day:
        raise ValueError('INVALID_PRICE_HISTORY')
    for d in dates:
        development_day(d, code)
    closes = [r['close'] for r in history]
    if not all(type(p) in (float, int) and math.isfinite(p) and p > 0 for p in closes):
        raise ValueError('INVALID_PRICE')
    rows = db.execute("""SELECT published,headline,source_hash FROM evidence WHERE day=?
                       AND origin='reconstructed' AND decision_eligible=0 ORDER BY published,source_hash""", (day,))
    text = []
    for pub, title, source_hash in rows:
        if datetime.fromisoformat(pub) >= before_open(day):
            raise ValueError('FUTURE_HEADLINE')
        text.append((title, source_hash))
    if not text:
        return dict(status='INPUT_UNAVAILABLE', decisionEligible=False)
    prices = [round(100*p/closes[0], 5) for p in closes]
    key = digest([code, day, dates, prices, text])
    data = {}
    for arm in ARMS:
        masked = arm.startswith('masked')
        item = dict(index=prices)
        if not masked:
            item.update(ticker=code, session=day)
        if arm.endswith('News'):
            item.update(headlines=[MASK.sub('■', title) if masked else title for title, _ in text])
        data[arm] = item
    return dict(status='REVIEW_ONLY', decisionEligible=False, origin='reconstructed',
                key=key, evidence=[h for _, h in text], arms=data)


def paired(rows):
    """Compare complete four-way judgments. Missing answers remain outside the denominator."""
    seen = set()
    counts = dict(complete=0, missing=0, newsChanges=0, maskedNewsChanges=0,
                  identityChangesPrice=0, identityChangesNews=0)
    for row in rows:
        key = row['key']
        if not key or key in seen:
            raise ValueError('DUPLICATE_PAIR')
        seen.add(key)
        if not all(row.get(a) in ('ALLOW', 'WAIT', 'AVOID') for a in ARMS):
            counts['missing'] += 1
            continue
        counts['complete'] += 1
        counts['newsChanges'] += row['price'] != row['priceNews']
        counts['maskedNewsChanges'] += row['maskedPrice'] != row['maskedPriceNews']
        counts['identityChangesPrice'] += row['price'] != row['maskedPrice']
        counts['identityChangesNews'] += row['priceNews'] != row['maskedPriceNews']
    return counts
