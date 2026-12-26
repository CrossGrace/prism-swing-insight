"""Post-close reconciliation evidence. Only ledger metadata is included in the local report."""
from collections import Counter
from datetime import datetime
import os

from tools import selected_paper
from tools.swing_live_ledger import State, apply, control, read_lines
from tools.swing_live_policy import minutes
from tools.swing_paper_diff import minute, paper_diff, without
from tools.pointb_local import save

CLOSING = 'T15:42'      # when the report of a day is due
PAPER = selected_paper.HOME/'010060'/'forward'
UNSEEN = ('프로그램 수정과 배포', '사람이 지켜본 일', '실행기를 다시 시작한 사람')     # no record says it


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


def summarize(events, session, torn, late=False):
    opened, close = minutes(session)
    wanted = set(range(opened, close-10))
    # The next morning the executor writes the end of the open orders into the record of the day before.
    if not events or torn or any(e['seq'] != i or e['at'][:10]!=session['date'] and not (late and e['at'][:10]>session['date'])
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


def by_hand(folder, rows, opened, until=None):
    """What people did for this day as far as a record shows it: (time, step). A late report counts only `until`."""
    day, found = folder.name, []
    # An approval typed after the last close report, in the evening or on a closed day, is a step of this day.
    # The first day of a stock has no such report, and everything typed before belongs to it.
    last = max((p for p in folder.parent.glob('20[0-9][0-9]-*') if p.name < day), default=None)
    after = str((control(last/'daily.json') or {}).get('at') or '') if last else ''
    if last and after[:10] != last.name:    # no report, or one made on the next trading day
        after = last.name+CLOSING

    def record(path, name, key='at', since=day):
        data = control(path)
        at = str(data.get(key)) if data else ''
        if at > since and at[:10] <= day:
            found.append((at, name(data)))
    # The scheduled preparation writes the standing approval that it used. Without one a person typed the phrase.
    for path in folder.glob('arm*.json'):
        record(path, lambda a: None if 'standing' in a else '당일 승인 입력')
    for path in folder.parent.glob('standing*.json'):
        record(path, lambda a: '상시 승인 입력', since=after)
    record(folder.parent/'approval-status.json', lambda a: dict(
        REVOKED='승인 해제', KILL_SWITCH='비상 정지', REVIEWED='정지 확인 입력').get(a.get('reason')), 'revokedAt', after)
    # The scheduled preflight ends at the open.
    record(folder/'preflight.json', lambda p: '장중 최종 점검' if minute(p['at']) >= opened else None)
    for e in rows:
        found.append((e['at'], '비상 정지' if e['type'] == 'halt' and e['reason'] == 'KILL_SWITCH' else
                      '정지 확인 입력' if e['type'] == 'reviewed' else
                      '직접 매매 기록 입력' if e['type'] == 'manual' else
                      '프로그램 밖에서 취소' if e['type'] == 'closed' and e.get('reason') == 'EXTERNAL' else None))
    # A kill switch and a review are in both records.
    return [dict(time=at[11:16], step=step if at[:10] == day else f'{step}({int(at[5:7])}월 {int(at[8:10])}일)')
            for at, step in sorted({(at[:16], step) for at, step in found if step and (until is None or at <= until)})]


def share(folder, rows, opened, until=None):
    """How much of the day the program did by itself. What no record shows stays unknown and is named."""
    rows = [e for e in rows if e['book'].startswith('LIVE/')]
    kinds = Counter(e['type'] for e in rows)
    orders = {(e['book'], e['id']) for e in rows if e['type'] == 'intent'}-{
        (e['book'], e['id']) for e in rows if e['type'] == 'closed' and e['state'] == 'not_submitted'}
    cancels = {(e['book'], e['id']) for e in rows if e['type'] == 'cancel_intent'}
    matched = {e['book']: e['ok'] for e in rows if e['type'] == 'reconcile'}      # the last answer of each book
    foreign = any('FOREIGN_ORDER' in e['problems'] for e in rows if e['type'] == 'reconcile')
    # The ledger notes that somebody else's order rests at the broker or that the holdings do not add up, but not how
    # many orders there were. Only the fills that the user confirmed afterwards can be counted.
    others = sum(f['date'] == folder.name for e in rows if e['type'] == 'manual' for f in e['fills'])
    strange = foreign or any(e['type'] == 'halt' and e['reason'] == 'MISMATCH' for e in rows)
    known = bool(others or not strange) and bool(matched) and all(ok is True for ok in matched.values())
    hand = by_hand(folder, rows, opened, until)
    done = len(orders)+len(cancels)
    if known and others:
        text = f'프로그램이 낸 주문은 {len(orders)}건, 사람이 직접 내서 체결된 주문은 {others}건입니다'
    elif foreign:
        text = f'프로그램이 낸 주문은 {len(orders)}건입니다. 다른 주문도 있었으나 건수는 기록에 없습니다'
    elif not known:
        text = f'프로그램이 낸 주문은 {len(orders)}건입니다. 다른 주문이 있었는지는 확인하지 못했습니다'
    else:
        text = f'주문 {len(orders)}건을 모두 프로그램이 냈습니다' if orders else '주문 없음'
    return dict(orders=len(orders), cancels=len(cancels), otherOrders=others if known else None, hand=hand,
                percent=100*done//(done+others+len(hand)) if known and (orders or others) else None, summary=text,
                restarts=kinds['restart'], lateStarts=sum(e['type'] == 'session' and not e['beforeOpen'] for e in rows),
                unseen=list(UNSEEN))


def judged(work, unknown):
    """A record that does not add up leaves that part unknown. It never stops the close report or the monitor."""
    try:
        return work()
    except (OSError, KeyError, TypeError, ValueError, AttributeError, StopIteration, ZeroDivisionError) as exc:
        print('unreadable', type(exc).__name__)
        return unknown


def additions(folder, opened, paper, until=None):
    """The two parts that this file adds to the reconciliation evidence."""
    rows, torn = read_lines(folder/'events.jsonl')
    lost = without('UNKNOWN')
    if torn or [e['seq'] for e in rows] != list(range(1, len(rows)+1)):
        return dict(share=None, paperDiff=lost)
    return dict(share=judged(lambda: share(folder, rows, opened, until), None),
                paperDiff=judged(lambda: paper_diff(folder, rows, paper), lost))


def compared(data):
    return data.get('paperDiff', {}).get('state', 'PENDING') != 'PENDING'


def report(root, session, at, paper=PAPER, late=False):
    folder = root/session['date']
    rows, torn = read_lines(folder/'events.jsonl')
    data = dict(summarize(rows, session, torn, late), date=session['date'], at=at.isoformat(), **({'late': True} if late else {}),
                **additions(folder, minutes(session)[0], paper, session['date']+CLOSING if late else None))
    old = control(folder/'daily.json') or {}
    if compared(old):
        data.update({k: old[k] for k in ('paperDiff', 'comparedAt') if k in old})
    save(folder/'daily.json', data)
    print(session['date'], data['state'])
    # A saved report requiring review is delivered separately by the alert monitor.
    return int(data['state'] == 'MISSING')


def report_late(root, session, at, paper=PAPER):
    """The report of a past day whose evening the PC missed. Made once, also of a record that cannot be read."""
    folder = root/session['date']
    if os.path.lexists(folder/'daily.json') or not (folder/'events.jsonl').exists():
        return
    try:
        if read_lines(folder/'events.jsonl')[0]:
            report(root, session, at, paper, late=True)
    except (KeyError, TypeError, ValueError, AttributeError) as exc:
        print('unreadable', type(exc).__name__)
        save(folder/'daily.json', dict(state='MISSING', date=session['date'], at=at.isoformat(), late=True,
                                       share=None, paperDiff=without('UNKNOWN')))


def finish(path, at, paper):
    data, day = control(path), path.parent.name
    later = path.parent.parent/'compare'/f'{day}.json'
    if data and data.get('date') == day and not compared(data) and not later.exists():
        more = additions(path.parent, 540, paper)
        if compared(more):
            save(later, dict(date=day, comparedAt=at.isoformat(), share=data.get('share', more['share']),
                             paperDiff=more['paperDiff']))


def complete(root, at, paper=PAPER):
    """The paper book closes after the 15:42 report. Write the comparison then, once, and next to the dated folders:
    swing_offline_guard stops a switch of the version when anything in those changes."""
    for path in sorted(root.glob('20[0-9][0-9]-*/daily.json'), reverse=True)[:10]:
        judged(lambda: finish(path, at, paper), None)
