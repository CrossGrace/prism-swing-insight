"""Read saved OCI observations into a separate paper portfolio. No provider calls."""
from datetime import date, datetime
import math
import os
import subprocess

from mi_service.store import KST, decode, digest, encode, local_day, require
from tools.local_luna import write
from tools.pointb_local import NODE, STATE, save
from tools.pointb_patterns import grade
from tools.pointb_quotes import clock, minute, morning, read

FIRST = '2026-12-21'


def collect(root, sessions, at):
    rows = []
    for day, opened, closing in sessions:
        start, end = minute(opened), minute(closing) - 10
        src = morning(root, day)
        require(datetime.fromisoformat(src['completed']) <= at and src['priorClose'] > 0 and src['ids'] in (['PRICE'], ['PRICE', 'FRED']))
        rec = dict(date=day, sessionStartMinute=start, priorCompleteClose=src['priorClose'],
                   bars=[], signals=[], continuousLast=end-1, answer=src['answer'], ids=src['ids'])
        rows.append(rec)
        current = at.hour * 60 + at.minute if day == at.date().isoformat() else end + 15
        if current < start:
            continue
        path = root / 'intraday' / day
        if current < start + 60 and not (path / 'book.json').exists():
            continue
        book = read(path / 'book.json')
        require(book['source'] == digest(src) and book['opening'] == start
                and local_day(book['observed']) == day and datetime.fromisoformat(book['observed']) <= at)
        bars = book['bars']
        times = [b['minute'] for b in bars]
        require(times and times == sorted(set(times)) and times[0] == start and times[-1] < min(end, current))
        require(all(all(math.isfinite(b[k]) and b[k] > 0 for k in ('open', 'high', 'low', 'close'))
                    and b['low'] <= min(b['open'], b['close']) <= max(b['open'], b['close']) <= b['high']
                    and math.isfinite(b['volume']) and b['volume'] >= 0 for b in bars))
        if current >= end:
            require(times[-1] == end-1 and read(path / clock(end) / 'status.json')['status'] == 'MARKED')
        rec['bars'] = bars
        for slot in range(start+60, min(end, current+1), 60):
            evt = read(path / clock(slot) / 'status.json')
            require(evt['date'] == day and evt['status'] in ('CHECKED', 'KEPT', 'AMENDED', 'MISSING', 'FAILED'))
            sig = evt['signal']
            require(sig['at'] == slot and sig['status'] in ('OK', 'MISSING') and times[-1] >= slot-1)
            if sig['status'] == 'OK':
                require(sig['close'] == next(b['close'] for b in bars if b['minute'] == slot-1))
                require(all(list(grade(sig, k)) == v for k, v in sig['methods'].items()))
            rec['signals'].append(sig)
    return rows


def report(root, sessions, at, *, persist_start=False):
    today = at.date().isoformat()
    out = dict(date=today, updated=at.isoformat(timespec='seconds'), policy='R4', firstDay=FIRST,
               mode='PAPER_ONLY', decisionEligible=False, status='PENDING' if today < FIRST else 'CLOSED')
    if not sessions or sessions[-1][0] != today:
        return out
    require(sessions[0][0] == FIRST)
    days = [s[0] for s in sessions]
    require(days == sorted(set(days)))
    # Only a missing prefix can defer inception. Never drop a session from a
    # portfolio that may already hold shares, or manufacture an empty bar.
    skipped = []
    for day in days:
        plan = root / 'sessions' / day / 'plan.json'
        status = root / 'status' / day / 'decision.json'
        if plan.exists():
            break
        require(not plan.is_symlink() and not (root / 'intraday' / day / 'book.json').exists())
        if status.exists():
            record = read(status)
            require(record['date'] == day and record['status'] == 'FAILED')
        else:
            require(not status.is_symlink())
        skipped.append(day)
    marker = root / 'r4' / 'start.json'
    out.update(missingBeforeStart=skipped, startedOn=None)
    if len(skipped) == len(days):
        require(not marker.exists())
        return dict(out, status='MISSING')
    remaining = sessions[len(skipped):]
    first = remaining[0][0]
    anchor = dict(startedOn=first, missingBeforeStart=skipped,
                  source=digest(morning(root, first)))
    require(not marker.is_symlink())
    if marker.exists():
        require(read(marker) == anchor)
    rows = collect(root, remaining, at)
    rows[0]['missingBeforeStart'] = skipped
    result = subprocess.run([NODE, '--no-warnings', 'tools/oci_r4.mjs'], input=encode(rows).encode(),
                            env={'PATH': os.defpath}, timeout=45, check=True, capture_output=True)
    out.update(decode(result.stdout), startedOn=first)
    bars = rows[-1]['bars']
    out['status'] = ('MARKED' if bars and bars[-1]['minute'] == minute(sessions[-1][2])-11
                     else 'INTRADAY' if bars else 'PREOPEN')
    if persist_start and not marker.exists():
        marker.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        write(marker, anchor)
    return out


def main():
    from swing_insight.__main__ import _krx_minute_sessions
    at = datetime.now(KST)
    path = STATE / 'r4' / 'latest.json'
    try:
        first = date.fromisoformat(FIRST)
        sessions = _krx_minute_sessions(first, at.date()) if at.date() >= first else []
        data = report(STATE, sessions, at, persist_start=True)
    except Exception:
        save(path, dict(status='MISSING', date=at.date().isoformat(), updated=at.isoformat()))
        raise
    save(path, data)
    print(data['date'], data['status'])


if __name__ == '__main__':
    main()
