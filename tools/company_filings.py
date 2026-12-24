"""Filings and key accounts of the watchlist companies, from the free OpenDART service into DB1.

    python -B -m tools.company_filings sync      fetch what is new (a few free calls per company)
    python -B -m tools.company_filings status    what is stored

Reference material for the dashboard and later research. No trading rule reads it.
Rows are only added: a corrected report has its own receipt number, so both versions stay.
`filed` is the public filing date (DART gives no time of day), `seen` is when this program received the row.
For the past, use `filed`; what an earlier program run could know is decided by `seen`.
"""
import argparse
from contextlib import closing
from datetime import date, timedelta
import fcntl
import io
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import xml.etree.ElementTree as ET
import zipfile

from mi_service.locate import DB1, symbols
from mi_service.store import local_day, now

STATE = Path.home()/'.local/state'
FILE = DB1+'/stores/company/company.sqlite3'
KEY = Path.home()/'.config/prism-research/opendart.key'
SITE = 'https://opendart.fss.or.kr/api/'
APP = 0x50434f4d
FIRST = '20230101'
REPORTS = {('분기', '03'): '11013', ('반기', '06'): '11012', ('분기', '09'): '11014', ('사업', '12'): '11011'}
PERIODIC = re.compile(r'(사업|반기|분기)보고서 \((\d{4})\.(\d\d)\)')
SCHEMA = f"""
BEGIN IMMEDIATE;
CREATE TABLE companies(symbol TEXT PRIMARY KEY, corp TEXT NOT NULL, name TEXT NOT NULL, seen TEXT NOT NULL);
CREATE TABLE filings(receipt TEXT PRIMARY KEY, symbol TEXT NOT NULL, title TEXT NOT NULL, filer TEXT NOT NULL,
  filed TEXT NOT NULL, note TEXT NOT NULL, seen TEXT NOT NULL);
CREATE INDEX filings_by_day ON filings(symbol,filed);
CREATE TABLE accounts(receipt TEXT NOT NULL, symbol TEXT NOT NULL, year INTEGER NOT NULL, report TEXT NOT NULL,
  scope TEXT NOT NULL, statement TEXT NOT NULL, place INTEGER NOT NULL, account TEXT NOT NULL, currency TEXT NOT NULL,
  amount INTEGER, total INTEGER, before INTEGER, before_total INTEGER, seen TEXT NOT NULL,
  PRIMARY KEY(receipt,scope,statement,place));
CREATE INDEX accounts_by_period ON accounts(symbol,year,report);
CREATE TABLE asked(receipt TEXT PRIMARY KEY, rows INTEGER NOT NULL, seen TEXT NOT NULL);
CREATE TABLE runs(symbol TEXT NOT NULL, at TEXT NOT NULL, result TEXT NOT NULL, calls INTEGER NOT NULL,
  filings INTEGER NOT NULL, accounts INTEGER NOT NULL);
PRAGMA application_id={APP};
COMMIT;"""


class Stopped(Exception):
    """A short reason without any address: the address carries the access key."""


class Dart:
    def __init__(self, key, send=None, pause=time.sleep):
        self.key, self.send, self.pause, self.calls = key, send or self._send, pause, 0

    @staticmethod
    def _send(url):
        with urllib.request.urlopen(url, timeout=30) as reply:
            return reply.read(40_000_001)

    def get(self, name, **query):
        url = SITE+name+'?'+urllib.parse.urlencode(dict(crtfc_key=self.key, **query))
        for attempt in range(3):
            self.calls += 1
            try:
                body = self.send(url)
            except urllib.error.HTTPError as exc:
                reason = f'HTTP_{exc.code}'
            except OSError as exc:
                reason = type(exc).__name__
            else:
                if len(body) > 40_000_000:
                    raise Stopped('TOO_LARGE')
                self.pause(.2)
                return body
            self.pause(5*(attempt+1))
        raise Stopped(reason)

    def rows(self, name, **query):
        """(rows, pages). DART answers 013 when there is nothing."""
        try:
            reply = json.loads(self.get(name, **query))
            status = reply['status']
        except (ValueError, KeyError, TypeError):
            raise Stopped('INVALID_REPLY') from None
        if status == '013':
            return [], 1
        if status != '000':
            raise Stopped('DART_'+str(status)[:3])
        return reply['list'], int(reply.get('total_page') or 1)

    def companies(self):
        """{symbol: (company number, name)} of all listed companies."""
        try:
            with zipfile.ZipFile(io.BytesIO(self.get('corpCode.xml'))) as archive:
                entry = archive.getinfo('CORPCODE.xml')
                if entry.file_size > 100_000_000:
                    raise Stopped('TOO_LARGE')
                root = ET.fromstring(archive.read(entry))
        except (zipfile.BadZipFile, KeyError, ET.ParseError):
            raise Stopped('INVALID_COMPANY_LIST') from None
        return {code: (row.findtext('corp_code').strip(), row.findtext('corp_name').strip())
                for row in root.iter('list') if (code := (row.findtext('stock_code') or '').strip())}


def access_key(path=KEY):
    if path.is_symlink() or not path.is_file() or path.stat().st_uid != os.getuid() or path.stat().st_mode & 0o077:
        raise Stopped('PRIVATE_KEY_REQUIRED')
    value = path.read_text().strip()
    if not re.fullmatch('[0-9a-f]{40}', value):
        raise Stopped('INVALID_KEY')
    return value


def store(file):
    file.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    db = sqlite3.connect(file, timeout=10)
    file.chmod(0o600)
    if not db.execute('SELECT count(*) FROM sqlite_schema').fetchone()[0]:
        db.executescript(SCHEMA)
    if db.execute('PRAGMA application_id').fetchone()[0] != APP:
        db.close()
        raise Stopped('INVALID_STORE')
    return db


def number(text):
    text = (text or '').replace(',', '').strip()
    return int(text) if re.fullmatch(r'-?\d+', text) else None        # An empty field stays unknown.


def day(text):
    return date(int(text[:4]), int(text[4:6]), int(text[6:])).isoformat()


def filings(db, dart, symbol, corp, today):
    """Add new filings. Asks again from ten days before the last complete run."""
    last = db.execute("SELECT max(at) FROM runs WHERE symbol=? AND result='OK'", (symbol,)).fetchone()[0]
    since = (date.fromisoformat(last[:10])-timedelta(10)).strftime('%Y%m%d') if last else FIRST
    page, pages, added = 1, 1, 0
    while page <= pages:
        rows, pages = dart.rows('list.json', corp_code=corp, bgn_de=since, end_de=today.strftime('%Y%m%d'),
                                last_reprt_at='N', page_no=page, page_count=100)
        for row in rows:
            if row['stock_code'] != symbol or row['corp_code'] != corp or not re.fullmatch(r'\d{14}', row['rcept_no']):
                raise Stopped('WRONG_COMPANY')
            added += db.execute('INSERT OR IGNORE INTO filings VALUES(?,?,?,?,?,?,?)', (
                row['rcept_no'], symbol, re.sub(r'\s+', ' ', row['report_nm']).strip(), row['flr_nm'].strip(),
                day(row['rcept_dt']), (row.get('rm') or '').strip(), now())).rowcount
        page += 1
    return added


def periods(db, symbol):
    """{(year, report): newest receipt} of the periodic reports."""
    result = {}
    for receipt, title in db.execute('SELECT receipt,title FROM filings WHERE symbol=? ORDER BY filed,receipt', (symbol,)):
        if found := PERIODIC.search(title):
            kind, year, month = found.groups()
            if (kind, month) not in REPORTS:
                raise Stopped('FISCAL_YEAR')     # Only companies whose year ends in December are supported.
            result[int(year), REPORTS[kind, month]] = receipt
    return result


def accounts(db, dart, symbol, corp, today):
    """Add the key accounts of every period whose newest report was not asked yet."""
    added = 0
    done = {r[0] for r in db.execute('SELECT receipt FROM asked')}
    for (year, report), receipt in sorted(periods(db, symbol).items()):
        if receipt in done:
            continue
        rows, _ = dart.rows('fnlttMultiAcnt.json', corp_code=corp, bsns_year=year, reprt_code=report)
        for row in rows:
            if row['stock_code'] != symbol or row['corp_code'] != corp or row['bsns_year'] != str(year) or \
                    row['reprt_code'] != report:
                raise Stopped('WRONG_COMPANY')
            added += db.execute('INSERT OR IGNORE INTO accounts VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)', (
                row['rcept_no'], symbol, year, report, row['fs_div'], row['sj_div'], int(row['ord']),
                row['account_nm'].strip(), row['currency'], number(row['thstrm_amount']),
                number(row.get('thstrm_add_amount')), number(row['frmtrm_amount']),
                number(row.get('frmtrm_add_amount')), now())).rowcount
        # DART extracts the figures some time after the filing. Ask again until they belong to this receipt.
        filed = date.fromisoformat(db.execute('SELECT filed FROM filings WHERE receipt=?', (receipt,)).fetchone()[0])
        if any(row['rcept_no'] == receipt for row in rows) or today-filed > timedelta(14):
            db.execute('INSERT INTO asked VALUES(?,?,?)', (receipt, len(rows), now()))
    return added


def sync(state, dart, names, today):
    """One transaction per company: a stopped run leaves no half-written company."""
    file, failed = state/FILE, []
    with closing(store(file)) as db, open(file.with_name('sync.lock'), 'a') as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            raise Stopped('ALREADY_RUNNING') from None
        known = dict(db.execute('SELECT symbol,corp FROM companies'))
        if missing := sorted(set(names)-set(known)):
            listed = dart.companies()
            with db:
                for symbol in missing:
                    if symbol in listed:
                        db.execute('INSERT INTO companies VALUES(?,?,?,?)', (symbol, *listed[symbol], now()))
                        known[symbol] = listed[symbol][0]
        for symbol in sorted(names):
            calls, new, figures = dart.calls, 0, 0
            try:
                if symbol not in known:
                    raise Stopped('UNKNOWN_COMPANY')
                with db:
                    new = filings(db, dart, symbol, known[symbol], today)
                    figures = accounts(db, dart, symbol, known[symbol], today)
                result = 'OK'
            except Stopped as exc:
                result, new, figures = str(exc), 0, 0
            except (KeyError, TypeError, ValueError):
                result, new, figures = 'INVALID_REPLY', 0, 0
            with db:
                db.execute('INSERT INTO runs VALUES(?,?,?,?,?,?)', (symbol, now(), result, dart.calls-calls, new, figures))
            print(symbol, result, 'filings', new, 'accounts', figures, 'calls', dart.calls-calls)
            if result != 'OK':
                failed.append(symbol)
    return 1 if failed else 0


def status(state):
    file = state/FILE
    if not file.is_file():
        print('NOT_STARTED')
        return 0
    with closing(sqlite3.connect(file.as_uri()+'?mode=ro', uri=True)) as db:
        for symbol, name in db.execute('SELECT symbol,name FROM companies ORDER BY symbol').fetchall():
            count, first, last = db.execute('SELECT count(*),min(filed),max(filed) FROM filings WHERE symbol=?', (symbol,)).fetchone()
            reports = db.execute('SELECT count(DISTINCT receipt) FROM accounts WHERE symbol=?', (symbol,)).fetchone()[0]
            run = db.execute('SELECT at,result FROM runs WHERE symbol=? ORDER BY rowid DESC LIMIT 1', (symbol,)).fetchone()
            print(symbol, name, 'filings', count, first, last, 'reports with accounts', reports, 'last run', *(run or ('none',)))
    return 0


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument('action', choices=('sync', 'status'))
    parser.add_argument('--state', type=Path, default=STATE)
    args = parser.parse_args(argv)
    os.umask(0o077)
    try:
        if args.action == 'status':
            return status(args.state)
        names = symbols(args.state/'prism-watchlist/symbols.json')
        if not names:
            raise Stopped('EMPTY_WATCHLIST')
        return sync(args.state, Dart(access_key()), names, date.fromisoformat(local_day(now())))
    except Stopped as exc:
        print('STOPPED', exc, file=sys.stderr)
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
