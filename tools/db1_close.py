"""Local-only append of one missing OCI daily receipt after the KRX auction."""
import argparse
from datetime import date
from functools import cache
from hashlib import sha256
from io import BytesIO
import os
from pathlib import Path
import shutil
import tempfile
from urllib.request import build_opener, HTTPRedirectHandler

from mi_service.dbv1.core import Fault, Store, check, shift, stamp
from mi_service.dbv1.intake import preserve
from mi_service.dbv1.kis_receipt import SYMBOL, TRADED, _insert_page, _rows
from mi_service.dbv1.market import materialize
from mi_service.store import backup, decode, digest, encode, local_day
from mi_service.kis_collector import SessionCalendar
from swing_insight.kis_minutes import BASE_URL, MINUTE_PATH, TOKEN_PATH
from tools.pointb_local import ROOT, minute_client
from tools.watch_prices import DAILY, HOME, daily_page, token, watch_calendar

ISSUER = 'OCI홀딩스'


class _NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


open_quote = build_opener(_NoRedirect).open


def due(store):
    at = store.clock()
    check(store.cal.covers(local_day(at)), 'CALENDAR_EXPIRED')
    return [s.date for s in store.cal.sessions if shift(s.close_at, 900) <= at][-2:]


def _positive_integer(value):
    return (isinstance(value, str) and value.isascii() and value.isdecimal()
            and 0 < len(value) <= 20 and int(value) > 0)


def _check_close(body, auction):
    """Keep the three independent close checks identifiable without logging prices."""
    rows = body.get('output2') if isinstance(body, dict) else None
    check(isinstance(rows, list) and len(rows) == 1 and isinstance(rows[0], dict)
          and rows[0].get('flng_cls_code') in TRADED, 'CLOSE_DAILY_RESPONSE')
    row = rows[0]
    price = row.get('stck_clpr')
    check(_positive_integer(price) and price == auction.get('stck_prpr'), 'CLOSE_PRICE_MISMATCH')
    volume, auction_volume = row.get('acml_vol'), auction.get('cntg_vol')
    check(_positive_integer(volume) and _positive_integer(auction_volume)
          and int(volume) >= int(auction_volume), 'CLOSE_VOLUME_MISMATCH')


def _capture(store, session, get_client):
    # Never accept a user-supplied file, receipt time, URL, symbol or price.
    client = get_client()
    pages = {}
    auction_row = None

    def capture(req, **kwargs):
        endpoint = req.selector.split('?', 1)[0]
        check(req.full_url.startswith(BASE_URL+'/') and (
            req.get_method() == 'POST' and req.selector == TOKEN_PATH or
            req.get_method() == 'GET' and endpoint in (DAILY, MINUTE_PATH)
            and endpoint not in pages), 'QUOTE_SCOPE')
        requested = store.clock()
        with open_quote(req, **kwargs) as response:
            wire = response.read(524289)
            seen = store.clock()
            check(response.status == 200 and len(wire) <= 524288, 'KIS_HTTP')
        if req.get_method() == 'GET':
            check(shift(session.close_at, 900) <= requested <= seen, 'RECEIPT_CLOCK')
            rec = dict(start=session.date, end=session.date, requested_at=requested,
                       received_at=seen, http=200, sha256=sha256(wire).hexdigest(),
                       query=req.selector, tr_id=req.get_header('Tr_id'))
            body = decode(wire)
            check(body['rt_cd'] == '0' and body['msg_cd'] == 'MCA00000'
                  and body['output1']['hts_kor_isnm'].strip() == ISSUER, 'ISSUER')
            if endpoint == DAILY:
                check(auction_row is not None, 'AUCTION_UNCONFIRMED')
                _check_close(body, auction_row)
            pages[endpoint] = rec, body, wire
        return BytesIO(wire)

    client._opener = capture
    token(client)
    day = session.date
    label = session.close.replace(':', '')+'00'
    client._minute_page(SYMBOL, day.replace('-', ''), label)
    auction, minute, evidence = pages[MINUTE_PATH]
    matches = [r for r in minute['output2'] if r['stck_cntg_hour'] == label
               and r['stck_bsop_date'] == day.replace('-', '')]
    check(len(matches) == 1 and matches[0]['cntg_vol'].isdecimal()
          and int(matches[0]['cntg_vol']) > 0, 'AUCTION_UNCONFIRMED')
    auction_row = matches[0]
    daily_page(client, SYMBOL, [day], ISSUER)
    rec, body, wire = pages[DAILY]
    check(auction['received_at'] <= rec['requested_at'] <= rec['received_at'] <= store.clock(),
          'RECEIPT_CLOCK')
    rows = list(_rows(store, rec, rec['requested_at'], rec['received_at'], body))
    request = dict(mode='kis-direct-close.v1', calendar=store.rev, receipt=rec, auction=auction)
    return request, body, wire, rows, minute, evidence


def _fingerprint(db):
    check(db.execute('PRAGMA integrity_check').fetchone()[0] == 'ok'
          and not db.execute('PRAGMA foreign_key_check').fetchone(), 'INTEGRITY')
    value = sha256()
    for line in db.iterdump():
        value.update(line.encode()+b'\n')
    return value.hexdigest()


def _latest(db, session):
    row = db.execute("""SELECT confirmed,available,ohlcv FROM db1_bars WHERE symbol=? AND interval='1d'
                        AND end=? AND origin='receipt' ORDER BY available DESC LIMIT 1""",
                     (SYMBOL, session.close_at)).fetchone()
    check(not row or row[0], 'QUARANTINED')
    return row


def _append(store, session, capture, expected):
    request, body, wire, rows, minute, evidence = capture
    with store.write() as db:
        check(_fingerprint(db) == expected and store.rev == request['calendar'] ==
              db.execute('SELECT revision FROM db1_config').fetchone()[0], 'ARCHIVE_CHANGED')
        check(not db.execute("SELECT 1 FROM db1_runs WHERE status='RUNNING'").fetchone(), 'BUSY')
        prior = _latest(db, session)
        if prior and prior['ohlcv'] == rows[0][1][6]:
            return False
        check(not prior or prior['available'] < request['receipt']['received_at'], 'STALE')
        auction = request['auction']
        seen = request['receipt']['received_at']
        result = _insert_page(store, db, request, 1, store.clock(), seen, body, wire, rows)
        check(result['inserted'] == 1 and _latest(db, session)['ohlcv'] == rows[0][1][6], 'NOT_INSERTED')
        preserve(db, result['run'], 'kis', 2, auction['received_at'], minute, None)
        db.execute('INSERT OR IGNORE INTO db1_responses VALUES(?,?)',
                   (auction['sha256'], evidence.decode('utf-8')))
        key = db.execute('SELECT raw FROM db1_inputs WHERE run=?', (result['run'],)).fetchone()[0]
        for interval in ('1d', '1w'):
            materialize(store, db, SYMBOL, interval, store.clock(), 'receipt', required_input=key)
        check(not db.execute('PRAGMA foreign_key_check').fetchone(), 'ORPHAN')
        return True


def sync(store, day, directory, apply, *, get_client=None):
    check(store.config.get('kis_receipts') and SYMBOL in store.config['symbols']
          and not store.config.get('watch_prices') and day in due(store), 'SCOPE')
    session = store.cal.session(day)
    with store.read() as db:
        prior = _latest(db, session)
        # A same-day reading may precede the final volume. Only recheck it on a later day.
        if prior and (local_day(prior['available']) != day or local_day(store.clock()) == day):
            return 'PRESENT'
    capture = _capture(store, session, get_client or minute_client)
    if prior and prior['ohlcv'] == capture[3][0][1][6]:
        return 'UNCHANGED'

    def change(target, expected):
        return _append(target, session, capture, expected)

    return _rehearse(store, directory, day, change, apply, 'REVISED' if prior else 'INSERTED')


def attempt(store, day, directory, apply, *, get_client=None):
    """After-hours trades move the broker's daily close until the next session. Nothing is stored before both agree.

    Until then this is a wait, also over a weekend or holiday. From the next session day it is a failure.
    """
    try:
        return sync(store, day, directory, apply, get_client=get_client)
    except Fault as exc:
        today = local_day(store.clock())
        # due() already proved that the calendar covers today.
        if exc.code != 'CLOSE_PRICE_MISMATCH' or store.cal.previous_session(today).date != day:
            raise
        return 'WAITING_NEXT_SESSION'


def _rehearse(store, directory, label, change, apply, status):
    size = (store.root/'mi.sqlite3').stat().st_size
    check(shutil.disk_usage(directory).free > 4*size + 64*1024**2, 'SPACE')
    folder = Path(tempfile.mkdtemp(prefix=label+'-', dir=directory))
    backup(store.root, folder/'backup')
    backup(folder/'backup', folder/'trial')
    saved = Store(folder/'backup')
    trial = Store(folder/'trial', store.clock)
    with saved.read() as db:
        before = _fingerprint(db)
    check(change(trial, before), 'RACE')
    with trial.read() as db:
        after = _fingerprint(db)
    check(not change(Store(trial.root, store.clock), after), 'REPLAY')
    with trial.read() as db:
        check(_fingerprint(db) == after, 'REPLAY')
    if not apply:
        return 'VERIFIED'
    check(change(store, before), 'RACE')
    return status


def _switch(store, cfg, proof):
    """The change to another calendar, with the replaced one and the proof in the history."""
    cfg = {k: v for k, v in cfg.items() if k != 'watch_prices'}
    cfg['revision'] = 'krx.' + digest([store.rev, proof])

    def change(target, expected):
        with target.write() as db:
            check(_fingerprint(db) == expected, 'ARCHIVE_CHANGED')
            if target.rev == digest(cfg):
                return False
            check(db.execute('SELECT revision FROM db1_config').fetchone()[0] == store.rev, 'DRIFT')
            check(not db.execute("SELECT 1 FROM db1_runs WHERE status='RUNNING'").fetchone(), 'BUSY')
            db.execute('''CREATE TABLE IF NOT EXISTS db1_calendar_history(
                revision TEXT PRIMARY KEY, calendar TEXT, proof TEXT, extended TEXT)''')
            db.execute('INSERT INTO db1_calendar_history VALUES(?,?,?,?)',
                       (store.rev, encode(store.config), encode(proof), target.clock()))
            db.execute('UPDATE db1_config SET calendar=?, revision=?', (encode(cfg), digest(cfg)))
            return True
    return change


def _calendar_scope(store, watch):
    check(store.config.get('kis_receipts') and not store.config.get('watch_prices')
          and watch.config.get('watch_prices') == 1 and store.lane == watch.lane, 'SCOPE')


def extend_calendar(store, watch, directory, apply):
    """Replay only validated CTCA0903R pages. No provider calls or pin changes."""
    _calendar_scope(store, watch)
    check(store.cal.first == watch.cal.first and store.cal.last <= watch.cal.last
          and store.cal.sessions == tuple(watch.cal.between(store.cal.first, store.cal.last)), 'CALENDAR_BASE')
    if store.cal.last == watch.cal.last:
        return 'PRESENT'
    cfg = dict(store.config, watch_prices=1)
    proof = []
    with watch.read() as db:
        check(db.execute('SELECT revision FROM db1_config').fetchone()[0] == watch.rev, 'DRIFT')
        versions = {rev: decode(value) for rev, value in db.execute('SELECT * FROM watch_versions')}
        versions[watch.rev] = watch.config
        pages = [(rev, received, decode(page))
                 for rev, received, page in db.execute('SELECT * FROM watch_calendar ORDER BY received')
                 if versions[rev]['coverage']['to'] > store.cal.last]
    # The archive has the later corrections of its own days already. Start from the days before them.
    for _, _, page in reversed(pages):
        if isinstance(page, dict) and page['date'] <= store.cal.last:
            cfg = watch_calendar.correct(cfg, dict(page, opened=not page['opened']))
    for rev, received, page in pages:
        target = versions[rev]
        check(stamp(received) == received <= store.clock() and digest(target) == rev, 'CALENDAR_PAGE')
        # Symbol additions can create extra revisions between two consecutive pages.
        parents = [v for key, v in versions.items() if v['coverage'] == cfg['coverage']
                   and v['symbols'] == target['symbols'] and digest(v) == key]
        check(any(_leads(p, page, target) for p in parents), 'CALENDAR_CHAIN')
        cfg = watch_calendar.step(cfg, page)
        proof.append(dict(revision=rev, received=received, rows=page))
    check(proof and cfg['coverage'] == watch.config['coverage']
          and SessionCalendar(cfg).sessions == watch.cal.sessions
          and cfg.get('continuous', {}) == watch.config.get('continuous', {}), 'CALENDAR_INCOMPLETE')
    return _rehearse(store, directory, 'calendar', _switch(store, cfg, proof), apply, 'EXTENDED')


def _leads(parent, page, target):
    """Several versions share one coverage since days can be corrected. The page fits only one of them."""
    try:
        return watch_calendar.step(parent, page) == target
    except Fault:
        return False


def correct_calendar(store, watch, directory, apply):
    """Take over the days that the watch calendar has otherwise. The archive's own calendar reaches further."""
    _calendar_scope(store, watch)
    with watch.read() as db:
        check(db.execute('SELECT revision FROM db1_config').fetchone()[0] == watch.rev, 'DRIFT')
        pages = [(rev, received, decode(page)) for rev, received, page in db.execute(
            'SELECT * FROM watch_calendar ORDER BY received')] if db.execute(
            "SELECT 1 FROM sqlite_master WHERE type='table' AND name='watch_calendar'").fetchone() else []
    last = {}
    for rev, received, page in pages:
        # A day that was closed long before is no correction. It comes with the page that extended the watch calendar.
        for row in [page] if isinstance(page, dict) else [
                dict(date=date.fromisoformat(r['bass_dt']).isoformat(), opened=r['opnd_yn'] == 'Y',
                     first=received, after=rev) for r in page]:
            last[row['date']] = rev, received, row
    cfg = dict(store.config, watch_prices=1)
    proof = []
    for day, (rev, received, page) in last.items():
        if not (store.cal.covers(day) and watch.cal.covers(day)) or bool(store.cal.session(day)) == page['opened']:
            continue
        check(stamp(received) == received <= store.clock()
              and bool(watch.cal.session(day)) == page['opened'], 'CALENDAR_PAGE')
        check(page['opened'] or not watch_calendar.traded(store, day, day), 'CALENDAR_BARS')
        cfg = watch_calendar.correct(cfg, page)
        proof.append(dict(revision=rev, received=received, rows=page))
    if not proof:
        return 'PRESENT'
    return _rehearse(store, directory, 'calendar', _switch(store, cfg, proof), apply, 'CORRECTED')


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    scope = parser.add_mutually_exclusive_group()
    scope.add_argument('--extend-calendar', action='store_true')
    scope.add_argument('--day', help='Limit to one of the two latest closed sessions')
    parser.add_argument('--apply', action='store_true')
    args = parser.parse_args()
    try:
        store = Store(ROOT/'archive')
        check(store.lane == 'archive', 'LANE')
        folder = ROOT/'close-backups'
        folder.mkdir(mode=0o700, exist_ok=True)
        check(not folder.is_symlink() and folder.stat().st_uid == os.getuid()
              and not folder.stat().st_mode & 0o077, 'PERMISSIONS')
        if args.extend_calendar:
            watch = Store(HOME/'market')
            print(watch.cal.last, extend_calendar(store, watch, folder, args.apply))
            return 0
        code = 0
        try:
            status = correct_calendar(store, Store(HOME/'market'), folder, args.apply)
            if status != 'PRESENT':
                print('calendar', status)
        except Exception as exc:        # the days do not wait for it
            print('DB1_CLOSE_FAILED', exc.code if isinstance(exc, Fault) else type(exc).__name__)
            code = 1
        store = Store(ROOT/'archive')
        get_client = cache(minute_client)
        for day in [args.day] if args.day else due(store):
            print(day, attempt(store, day, folder, args.apply, get_client=get_client))
    except Exception as exc:
        print('DB1_CLOSE_FAILED', exc.code if isinstance(exc, Fault) else type(exc).__name__)
        return 1
    return code


if __name__ == '__main__':
    raise SystemExit(main())
