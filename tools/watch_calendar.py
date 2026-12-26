"""Bounded extension and correction of the private KRX calendar with the KIS open-day register.

By hand, for a day that the daily look leaves to a person:
python -B -m tools.watch_calendar --day 2027-03-02 --closed [--apply]
"""
import argparse
from contextlib import suppress
from datetime import date, datetime, timedelta
import fcntl
import os
from urllib.parse import urlencode
from urllib.request import Request

from mi_service.dbv1.core import Fault, Store, check, continuous_phases, shift, stamp
from mi_service.kis_collector import SessionCalendar
from mi_service.store import KST, decode, digest, encode, instant, local_day, now
from swing_insight.kis_minutes import BASE_URL
from tools.pointb_local import save

# KRX 2026-12-17 notice. The holiday endpoint does not report special hours.
SPECIAL = {'2027-01-04': ('10:00', '15:30')}
# Require another verified schedule before the next delayed exam opening.
HOURS_THROUGH = '2027-10-31'
NORMAL = ('09:00', '15:30')
KEPT = 14 * 86400       # seconds that a corrected day stays in the record of the daily look


def extend(config, rows):
    old = SessionCalendar(config)
    start = date.fromisoformat(old.last) - timedelta(days=3)
    check(config.get('watch_prices') == 1 and 5 <= len(rows) <= 100, 'CALENDAR_PAGE')
    sessions = list(config['sessions'])
    phases = dict(config.get('continuous', {}))
    through = old.last
    for i, row in enumerate(rows):
        day = start + timedelta(days=i)
        key = day.isoformat()
        check(row['bass_dt'] == day.strftime('%Y%m%d') and row['opnd_yn'] in ('Y','N'), 'CALENDAR_SEQUENCE')
        opened = row['opnd_yn'] == 'Y'
        if key <= old.last:
            check(bool(old.session(key)) == opened, 'CALENDAR_CONFLICT')
            continue
        if key > HOURS_THROUGH:
            break
        check(not opened or day.weekday() < 5, 'CALENDAR_WEEKEND')
        check(key not in SPECIAL or opened, 'CALENDAR_SPECIAL')
        through = key
        if not opened:
            continue
        opening, closing = SPECIAL.get(key, NORMAL)
        sessions.append(dict(date=key, sequence=sessions[-1]['sequence']+1, open=opening, close=closing))
        if key in SPECIAL:
            phases[key] = dict(start=key+'T'+opening+':00+09:00',end=key+'T15:20:00+09:00')
    check(through > old.last, 'HOURS_REVIEW')
    result = dict(config, coverage={**config['coverage'],'to':through}, sessions=sessions,
                  continuous=phases, revision='watch.'+digest([config['revision'],rows]))
    continuous_phases(result, SessionCalendar(result))
    return result


def correct(config, change):
    """Close one stored day, or open it with the normal hours."""
    cal = SessionCalendar(config)
    check(config.get('watch_prices') == 1 and set(change) == {'date','opened','first','after'}
          and type(change['opened']) is bool, 'CALENDAR_PAGE')
    day, opened = change['date'], change['opened']
    check(cal.covers(day), 'CALENDAR_COVERAGE')
    stored = cal.session(day)
    check(bool(stored) != opened, 'CALENDAR_UNCHANGED')
    check(date.fromisoformat(day).weekday() < 5, 'CALENDAR_WEEKEND')
    check(day not in SPECIAL and day not in config.get('continuous', {})
          and (opened or (stored.open, stored.close) == NORMAL), 'CALENDAR_SPECIAL')
    sessions = [row for row in config['sessions'] if row['date'] != day]
    if opened:
        sessions.append(dict(date=day, open=NORMAL[0], close=NORMAL[1]))
        sessions.sort(key=lambda row: row['date'])
    first = config['sessions'][0]['sequence']
    result = dict(config, sessions=[dict(row, sequence=first+i) for i, row in enumerate(sessions)],
                  revision='watch.'+digest([config['revision'],change]))
    continuous_phases(result, SessionCalendar(result))
    return result


def step(config, page):
    """One stored page: the list of an extension or the dict of a correction."""
    return correct(config, page) if isinstance(page, dict) else extend(config, page)


def register(client, get_token, start):
    params = dict(BASS_DT=start.strftime('%Y%m%d'),CTX_AREA_NK='',CTX_AREA_FK='')
    req = Request(BASE_URL+'/uapi/domestic-stock/v1/quotations/chk-holiday?'+urlencode(params),
                  headers={'authorization':'Bearer '+get_token(client), 'appkey':client.app_key,
                           'appsecret':client.app_secret, 'tr_id':'CTCA0903R','custtype':'P'})
    payload = client._get_json(req)
    check(payload['rt_cd']=='0' and payload['msg_cd']=='KIOK0500', 'CALENDAR_RESPONSE')
    return [{k:r[k] for k in ('bass_dt','opnd_yn')} for r in payload['output']]


def says(client, get_token, day):
    """Whether the register calls this one day open. It is not known whether it answers for a past day."""
    row = register(client, get_token, date.fromisoformat(day))[0]
    check(row['bass_dt'] == day.replace('-','') and row['opnd_yn'] in ('Y','N'), 'CALENDAR_SEQUENCE')
    return row['opnd_yn'] == 'Y'


def traded(store, first, last, intervals=('1d','1m')):
    """Whether the store holds any bar from the first to the last day, also a quarantined one."""
    start, end = instant(first+'T00:00:00+09:00'), shift(instant(last+'T00:00:00+09:00'), 86400)
    with store.read() as db:
        return any(db.execute('SELECT 1 FROM db1_bars WHERE symbol=? AND interval=? AND end>=? AND end<? LIMIT 1',
                              (symbol, interval, start, end)).fetchone()
                   for symbol in store.config['symbols'] for interval in intervals)


def rested(store, client, get_token, day):
    """Whether the exchange was closed on a passed stored open day of which the store has no bar at all.

    The register decides. When it gives no usable answer the bars may: the daily bars are always asked for the whole
    range, so a day that is missing between daily bars that are there had no trading. Without later ones they were
    perhaps only not collected yet, and without earlier ones the day may lie before the first collection.
    """
    try:
        return not says(client, get_token, day)
    except Exception as exc:
        failed(exc)
    after = (date.fromisoformat(day) + timedelta(days=1)).isoformat()
    before = (date.fromisoformat(day) - timedelta(days=1)).isoformat()
    return (traded(store, store.cal.first, before, ('1d',))
            and traded(store, after, local_day(now()), ('1d',)))


def reserved(at):
    """The broker gives one permission a minute. During these hours it belongs to the live preparation and executor."""
    return '08:00' <= datetime.fromisoformat(at).astimezone(KST).strftime('%H:%M') < '15:45'


def last_look(path):
    """The record of the last look. Empty when there is none or it is damaged."""
    try:
        look = decode(path.read_bytes())
        times = [look['at'], *(r['first'] for r in look['changed'] if 'first' in r),
                 *(r['at'] for r in look.setdefault('corrected', []))]
        if all(stamp(t) == t for t in times) and all(r['date'] and type(r['now']) is bool for r in look['changed']):
            return look
    except (OSError, ValueError, KeyError, TypeError, AttributeError, Fault):
        pass
    return {}


def failed(exc):
    print(encode({'calendar-check':'ERROR','reason':exc.code if isinstance(exc,Fault)
                  else type(exc).__name__}), flush=True)


def as_change(config, row):
    return dict(date=row['date'], opened=row['now'], first=row['first'], after=config['revision'])


def correctable(config, row):
    try:
        return bool(correct(config, as_change(config, row)))
    except (Fault, ValueError):
        return False


def recheck(store, client, get_token, path):
    """Once a day, record the stored days that the register opens or closes now.

    Returns the record and those of its days that are sure enough to be corrected.
    """
    at = now()
    today, old, cal = local_day(at), last_look(path), store.cal
    if reserved(at) or old and local_day(old['at']) == today:
        return {}, []
    start = date.fromisoformat(today)
    rows = register(client, get_token, start)
    check(5 <= len(rows) <= 100, 'CALENDAR_PAGE')
    found = []
    for i, row in enumerate(rows):
        day = start + timedelta(days=i)
        key = day.isoformat()
        check(row['bass_dt'] == day.strftime('%Y%m%d') and row['opnd_yn'] in ('Y','N'), 'CALENDAR_SEQUENCE')
        opened = row['opnd_yn'] == 'Y'
        if cal.covers(key) and bool(cal.session(key)) != opened:
            found.append((key, opened))
    seen = {(r['date'], r['now']): r.get('first', at) for r in old.get('changed', [])}
    # Days that have passed without any bar: those that the last record calls closed, and the last five after a question.
    passed = [s.date for s in cal.sessions if s.date < today]
    for day in reversed(passed):
        named = (day, False) in seen
        if (named or day in passed[-5:]) and not traded(store, day, day) and (
                named or rested(store, client, get_token, day)):
            found.insert(0, (day, False))
    changed = [dict(date=day, stored=not opened, now=opened, first=min(seen.get((day, opened), at), at))
               for day, opened in found]
    for row in changed:
        # With more than two days the register or the calendar is wrong in general.
        if len(changed) > 2 or not correctable(store.config, row):
            row['stuck'] = True
    look = {'version':1, 'at':at, 'from':today, 'through':key, 'changed':changed,
            'corrected':[r for r in old.get('corrected', []) if shift(r['at'], KEPT) > at]}
    save(path, look)
    # Never today: held shares would be left alone if the register were wrong. A coming day needs two different days.
    return look, [r for r in changed if 'stuck' not in r and
                  (r['date'] < today or r['date'] > today and local_day(r['first']) < today)]


def settle(look, change):
    """Move a day that was written from the changed to the corrected ones."""
    look['changed'] = [r for r in look['changed'] if r['date'] != change['date']]
    look['corrected'].append(dict(date=change['date'], opened=change['opened'], at=now()))


def write(store, page):
    """Put one page into effect, in one transaction with its history. Returns the store with the new calendar."""
    config = step(store.config, page)
    with store.write() as db:
        check(store.lane=='archive' and store.rev==db.execute('SELECT revision FROM db1_config').fetchone()[0],
              'CALENDAR_CHANGED')
        db.execute('CREATE TABLE IF NOT EXISTS watch_versions(revision TEXT PRIMARY KEY, config TEXT)')
        db.execute('INSERT OR IGNORE INTO watch_versions SELECT revision,calendar FROM db1_config')
        db.execute('CREATE TABLE IF NOT EXISTS watch_calendar(revision TEXT PRIMARY KEY, received TEXT, page TEXT)')
        received, last = now(), db.execute('SELECT max(received) FROM watch_calendar').fetchone()[0]
        if last and received <= last:       # The followers replay the pages in this order.
            received = shift(last, 1e-6)
        db.execute('INSERT INTO watch_calendar VALUES(?,?,?)',(digest(config),received,encode(page)))
        db.execute('UPDATE db1_config SET calendar=?,revision=?',(encode(config),digest(config)))
    return Store(store.root)


def maintain(store, client, get_token, path):
    try:        # Neither the look nor a correction may fail the collection. swing_alert tells it.
        look, sure = recheck(store, client, get_token, path)
        for row in sure:
            change = as_change(store.config, row)
            try:
                store = write(store, change)
            except Exception as exc:
                row['stuck'] = True         # until the next look tries it again
                failed(exc)
            else:
                settle(look, change)
        if sure:
            save(path, look)
    except Exception as exc:
        failed(exc)
    last = date.fromisoformat(store.cal.last)
    if (last-date.fromisoformat(local_day(now()))).days >= 30:
        return store
    return write(store, register(client, get_token, last - timedelta(days=3)))


def by_hand(day, opened, apply):
    from tools import watch_prices as prices        # it imports this module
    check(not reserved(now()), 'CALENDAR_HOURS')
    with (prices.HOME/'watch-prices.lock').open('a') as lock:
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        store, path = Store(prices.HOME/'market'), prices.HOME/'calendar-check.json'
        look, at = last_look(path), now()
        first = next((r['first'] for r in look.get('changed', []) if r['date'] == day and 'first' in r), at)
        change = dict(date=day, opened=opened, first=first, after=store.config['revision'])
        count = len(correct(store.config, change)['sessions'])
        check(day != local_day(at), 'CALENDAR_TODAY')       # as in the daily look, which takes it tomorrow
        passed = day < local_day(at)
        check(not passed or not traded(store, day, day), 'CALENDAR_BARS')
        client = prices.minute_client()
        check(rested(store, client, prices.token, day) if passed and not opened
              else says(client, prices.token, day) == opened, 'CALENDAR_REGISTER')
        if apply:
            write(store, change)
            if look:
                settle(look, change)
                with suppress(OSError):         # the next look finds no difference
                    save(path, look)
    return dict(day=day, stored=not opened, now=opened, sessions=[len(store.config['sessions']), count], written=apply)


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description='Correct one stored opening day after the register, or the bars around a passed day, have confirmed it.')
    parser.add_argument('--day', required=True)
    state = parser.add_mutually_exclusive_group(required=True)
    state.add_argument('--open', action='store_true')
    state.add_argument('--closed', action='store_true')
    parser.add_argument('--apply', action='store_true', help='Write it. Without this only show what would change')
    args = parser.parse_args()
    try:
        print(encode(by_hand(args.day, args.open, args.apply)))
    except Exception as exc:
        print('CALENDAR_CORRECTION_FAILED', exc.code if isinstance(exc, Fault) else type(exc).__name__)
        return 1
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
