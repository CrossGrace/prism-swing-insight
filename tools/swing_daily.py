"""Post-close reconciliation evidence. Only ledger metadata is included in the local report."""
from collections import Counter
from datetime import datetime

from tools.swing_live_ledger import State, apply, read_lines
from tools.swing_live_policy import minutes
from tools.pointb_local import save


def reconciliation(rows):
    """Count discarded inquiries separately from genuine mismatches."""
    values = [e['ok'] for e in rows if e['type'] == 'reconcile']
    first = None
    seconds = []
    for e in rows:
        if e['type'] != 'reconcile':
            continue
        value = e['ok']
        if value is None and first is None:
            first = datetime.fromisoformat(e['at'])
        elif value is True and first is not None:
            elapsed = (datetime.fromisoformat(e['at']) - first).total_seconds()
            if elapsed < 0:
                raise ValueError('reconciliation clock')
            seconds.append(elapsed)
            first = None
        elif value is not None and value is not True:
            first = None
    return dict(reconciliations=len(values), lastOK=values[-1] if values else None,
                failed=sum(v is not True and v is not None for v in values),
                unconfirmed=sum(v is None for v in values),
                recoveredSeconds=sum(seconds), longestRecoveredSeconds=max(seconds, default=0))


def order_state(rows):
    """Use the same order transitions as the ledger to detect unresolved orders."""
    state = State()
    try:
        for e in rows:
            if e['type'] in ('session', 'intent', 'accepted', 'unknown', 'fill', 'closed', 'manual') or e['type'].startswith('cancel_'):
                apply(state, e)
        return bool(state.open() or state.unresolved), False
    except (KeyError, TypeError, ValueError, AttributeError, ZeroDivisionError):
        return False, True


def summarize(events, session, torn):
    opened, close = minutes(session)
    wanted = set(range(opened, close-10))
    if not events or torn or any(e['seq'] != i or e['at'][:10]!=session['date']
                                 for i,e in enumerate(events,1)):
        return dict(state='MISSING', expected=len(wanted))
    reports = {}
    for book in sorted({e['book'] for e in events}):
        if book not in ('DRY_RUN/r4','DRY_RUN/r5','LIVE/r4','LIVE/r5','LIVE/one-share-test'):
            raise ValueError('unknown book')
        rows = [e for e in events if e['book']==book]
        counts = Counter(e['type'] for e in rows)
        seen = {e['minute'] for e in rows if e['type']=='observed'}
        missing = sorted(wanted-seen) if book.startswith('DRY_RUN') else None
        try:
            compared = reconciliation(rows)
            bad_clock = False
        except (ValueError, TypeError, KeyError):
            compared = dict(reconciliations=0, lastOK=None, failed=0, unconfirmed=0,
                            recoveredSeconds=0, longestRecoveredSeconds=0)
            bad_clock = True
        open_order, invalid = order_state(rows)
        reasons = []
        if bad_clock:
            reasons.append('LEDGER_INVALID')
        if missing:
            reasons.append('MISSING_MINUTES')
        if compared['failed']:
            reasons.append('RECONCILE_FAILED')
        if compared['lastOK'] is not True:
            reasons.append('LAST_RECONCILE')
        if not counts['session_end']:
            reasons.append('SESSION_NOT_ENDED')
        for kind, reason in (('error', 'ERROR'), ('unknown', 'UNKNOWN_ORDER'), ('halt', 'HALT')):
            if counts[kind]:
                reasons.append(reason)
        if open_order:
            reasons.append('OPEN_ORDER')
        if invalid and 'LEDGER_INVALID' not in reasons:
            reasons.append('LEDGER_INVALID')
        reports[book] = dict(minutes=len(seen), missing=missing, **compared, reasons=reasons,
            events={k:counts[k] for k in ('intent','accepted','fill','cancel_intent','cancel_open',
                    'cancel_rejected','closed','error','unknown','cancel_unknown','halt','session_end')})
    ok = all(not r['reasons'] for r in reports.values())
    return dict(state='COMPLETE' if ok else 'REVIEW', expected=len(wanted), books=reports)


def report(root, session, at):
    folder = root/session['date']
    rows, torn = read_lines(folder/'events.jsonl')
    data = summarize(rows, session, torn)
    save(folder/'daily.json', dict(data, date=session['date'], at=at.isoformat()))
    print(session['date'], data['state'])
    # A saved report requiring review is delivered separately by the alert monitor.
    return int(data['state'] == 'MISSING')
