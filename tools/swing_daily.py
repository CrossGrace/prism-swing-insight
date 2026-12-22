"""Post-close reconciliation evidence. Only ledger metadata is included in the local report."""
from collections import Counter

from tools.swing_live_ledger import read_lines
from tools.swing_live_policy import minutes
from tools.pointb_local import save


def summarize(events, session, torn):
    opened, close = minutes(session)
    wanted = set(range(opened, close-10))
    if not events or torn or any(e['seq'] != i or e['at'][:10]!=session['date']
                                 for i,e in enumerate(events,1)):
        return dict(state='MISSING', expected=len(wanted))
    reports = {}
    for book in sorted({e['book'] for e in events}):
        if book not in ('DRY_RUN/r4','LIVE/r4','LIVE/one-share-test'):
            raise ValueError('unknown book')
        rows = [e for e in events if e['book']==book]
        counts = Counter(e['type'] for e in rows)
        seen = {e['minute'] for e in rows if e['type']=='observed'}
        missing = sorted(wanted-seen) if book.startswith('DRY_RUN') else None
        reconciled = [e['ok'] for e in rows if e['type']=='reconcile']
        reports[book] = dict(minutes=len(seen), missing=missing, reconciliations=len(reconciled),
            lastOK=reconciled[-1] if reconciled else None, failed=sum(v is not True for v in reconciled),
            events={k:counts[k] for k in ('intent','accepted','fill','cancel_intent','cancel_open',
                    'cancel_rejected','closed','error','unknown','cancel_unknown','halt','session_end')})
    ok = all(not r['missing'] and r['lastOK'] is True and not r['failed']
             and r['events']['session_end'] and not any(r['events'][k] for k in ('error','unknown','cancel_unknown','halt'))
             for r in reports.values())
    return dict(state='COMPLETE' if ok else 'REVIEW', expected=len(wanted), books=reports)


def report(root, session, at):
    folder = root/session['date']
    rows, torn = read_lines(folder/'events.jsonl')
    data = summarize(rows, session, torn)
    save(folder/'daily.json', dict(data, date=session['date'], at=at.isoformat()))
    print(session['date'], data['state'])
    return int(data['state'] != 'COMPLETE')
