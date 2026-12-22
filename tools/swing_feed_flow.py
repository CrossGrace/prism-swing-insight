"""Investor and program flows in their own SQLite file. Never the chart DB, never DB1, never a trading rule.

Every observation is kept with the time it was seen; a revision is a new row. One series holds one kind of
figure, and readers must name the series, so estimates and published figures cannot be mixed:
- investor_estimate  intraday estimate typed in by broker staff, shares only (HHPTJ04160200), slot = round 1-5
- investor_daily     published daily figures, may still be revised (FHPTJ04160001), slot = ''
- program_daily      daily program trading (FHPPG04650201), slot = ''
- program_intraday   program trading so far, from REST (FHPPG04650101), slot = HHMMSS
- program_live       program trading so far, from the websocket, slot = HH:MM
`date_basis` is 'derived' when the response has no date and our trading calendar supplied it.
Field names follow the official samples. UNCONFIRMED: the unit of amounts (derived from each row's own
average price, null when unclear) and what the estimate returns before its first round is published.
"""
from contextlib import closing
from datetime import datetime, timedelta
import json
import sqlite3
from urllib.request import ProxyHandler, build_opener

from tools import swing_health as h
from tools.swing_feed_protocol import number, won
from tools.watch_prices import token

APP = 0x50464c57
SCHEMA = f"""
PRAGMA application_id={APP};
CREATE TABLE IF NOT EXISTS observations(
  id INTEGER PRIMARY KEY, symbol TEXT NOT NULL,
  series TEXT NOT NULL CHECK(series IN ('investor_estimate','investor_daily','program_daily',
                                        'program_intraday','program_live')),
  business_date TEXT NOT NULL, date_basis TEXT NOT NULL CHECK(date_basis IN ('derived','broker')),
  slot TEXT NOT NULL, observed_at TEXT NOT NULL, figures TEXT NOT NULL,
  UNIQUE(symbol, series, business_date, slot, observed_at));
CREATE VIEW IF NOT EXISTS latest AS SELECT * FROM observations AS o WHERE id=(SELECT id FROM observations
  WHERE symbol=o.symbol AND series=o.series AND business_date=o.business_date AND slot=o.slot
  ORDER BY observed_at DESC, id DESC LIMIT 1);
"""
ROUNDS = {'1': '09:30', '2': '10:00', '3': '11:20', '4': '13:20', '5': '14:30'}
INVESTORS = dict(foreign=('frgn', 'qty'), institution=('orgn', 'qty'), individual=('prsn', 'qty'),
                 other=('etc', 'qty'), securities=('scrt', 'qty'), trust=('ivtr', 'qty'),
                 privateFund=('pe_fund', 'vol'), bank=('bank', 'qty'), insurance=('insu', 'qty'),
                 merchantBank=('mrbn', 'qty'), pension=('fund', 'qty'), otherCorporate=('etc_corp', 'vol'),
                 otherOrganization=('etc_orgt', 'vol'))


class Unpublished(ValueError):
    """The broker answered, but not with today's figures yet."""


class Store:
    def __init__(self, path):
        self.path = path
        with closing(self._open()) as db:
            known = db.execute('PRAGMA application_id').fetchone()[0]
            if known != APP and db.execute('SELECT count(*) FROM sqlite_master').fetchone()[0]:
                raise ValueError('not a flow store')
            db.executescript(SCHEMA)
        path.chmod(0o600)

    def _open(self):
        return sqlite3.connect(self.path, timeout=5)

    def add(self, symbol, series, rows, observed_at, basis):
        """`rows` is [(business date, slot, figures)]. All of them or none."""
        stamp = observed_at.isoformat(timespec='milliseconds')
        with closing(self._open()) as db, db:
            db.executemany('INSERT INTO observations(symbol,series,business_date,date_basis,slot,observed_at,'
                           'figures) VALUES(?,?,?,?,?,?,?) '
                           'ON CONFLICT(symbol,series,business_date,slot,observed_at) DO NOTHING',
                           [(symbol, series, day, basis, slot, stamp, json.dumps(figures))
                            for day, slot, figures in rows])

    def latest(self, symbol, series, day):
        """{slot: figures} of one series, newest observation of each slot."""
        with closing(self._open()) as db:
            return {slot: json.loads(figures) for slot, figures in db.execute(
                'SELECT slot,figures FROM latest WHERE symbol=? AND series=? AND business_date=? ORDER BY slot',
                (symbol, series, day))}


# ------------------------------------------------------------------- responses

def amount(text, unit):
    value = number(text)
    return value*unit if value is not None and unit else None


def estimate_rows(rows, at, opened, before):
    """[(slot, figures)] of today's rounds. The response has no date, so prove it is not yesterday's.

    `before` is what we stored for the previous business day, by slot.
    """
    result = {}
    for row in rows:
        slot = str(row.get('bsop_hour_gb') or '').strip()
        foreign, institution, combined = (number(str(row.get(name) or '').strip()) for name in (
            'frgn_fake_ntby_qty', 'orgn_fake_ntby_qty', 'sum_fake_ntby_qty'))
        if slot not in ROUNDS or not any((foreign, institution, combined)):
            continue        # An all-zero or blank round has not been published.
        if at.strftime('%H:%M') < max(ROUNDS[slot], opened):
            raise Unpublished('previous session')
        if slot == '1':
            # Institutions report from 10:00. Their 0 at 09:30 is a placeholder, and so is the sum.
            institution = combined = None
        result[slot] = dict(foreignQty=foreign, institutionQty=institution, combinedQty=combined)
    shared = result.keys() & before.keys()
    if shared and all(result[slot] == before[slot] for slot in shared):
        raise Unpublished('previous session')
    if not result:
        raise Unpublished('no round yet')
    return sorted(result.items())


def day_of(row, until):
    text = str(row.get('stck_bsop_date') or '')
    day = datetime.strptime(text, '%Y%m%d').date().isoformat()
    if day > until:
        raise ValueError('date')
    return day


def investor_rows(rows, until):
    result = []
    for row in rows:
        figures = {name+'Qty': number(row.get(f'{code}_ntby_{kind}')) for name, (code, kind) in INVESTORS.items()}
        if not any(figures.values()):
            continue        # Today's row exists before it is filled in.
        close = number(row.get('stck_clpr'))
        unit = won(number(row.get('frgn_shnu_tr_pbmn')), number(row.get('frgn_shnu_vol')), close)
        figures.update({name+'Amount': amount(row.get(f'{code}_ntby_tr_pbmn'), unit)
                        for name, (code, _) in INVESTORS.items()})
        result.append((day_of(row, until), '', dict(figures, close=close)))
    return result


def program_figures(row, price):
    sold, bought, net = (number(row.get(f'whol_smtn_{side}')) for side in ('seln_vol', 'shnu_vol', 'ntby_qty'))
    if None in (sold, bought, net) or net != bought-sold or not (sold or bought):
        return None
    side, volume = ('shnu', bought) if bought >= sold else ('seln', sold)
    unit = won(number(row.get(f'whol_smtn_{side}_tr_pbmn')), volume, number(price))
    return dict(sellQty=sold, buyQty=bought, netQty=net,
                netAmount=amount(row.get('whol_smtn_ntby_tr_pbmn'), unit))


def program_day_rows(rows, until):
    pairs = [(row, program_figures(row, row.get('stck_clpr'))) for row in rows]
    return [(day_of(row, until), '', figures) for row, figures in pairs if figures]


def program_time_rows(rows, at):
    """Times only, no date. A time still to come means these are the previous session's rows."""
    result = []
    for row in rows:
        slot = str(row.get('bsop_hour') or '')
        datetime.strptime(slot, '%H%M%S')
        if slot > at.strftime('%H%M%S'):
            raise Unpublished('previous session')
        figures = program_figures(row, row.get('stck_prpr'))
        if figures:
            result.append((at.date().isoformat(), slot, figures))
    return result


# ------------------------------------------------------------------ collection

def client():
    """The project's own credential loader, with redirects and proxies off as in swing_health."""
    value = h.minute_client()
    opener = build_opener(ProxyHandler({}), h.NoRedirect())
    value._opener = lambda request, timeout: opener.open(request, timeout=min(5, timeout))
    return value


def reader(kis):
    def fetch(api, tr, output, **params):
        token(kis)
        rows = h.kis(kis, 'quotations/'+api, tr, params)[output]
        if not isinstance(rows, list):
            raise ValueError('rows')
        return rows
    return fetch


def collect(fetch, store, symbols, clock, calendar=h.calendar_info):
    """Ask only for what can exist now. Returns the number of failed requests."""
    now = clock()
    previous, session, _ = calendar(now)
    if session is None:
        print('flows: market closed', flush=True)
        return 0
    today, hm = now.date().isoformat(), now.strftime('%H:%M')
    settled = (datetime.fromisoformat(f"{today}T{session['close']}")+timedelta(minutes=10)).strftime('%H:%M')

    def estimate(code):
        rows = fetch('investor-trend-estimate', 'HHPTJ04160200', 'output2', MKSC_SHRN_ISCD=code)
        seen = clock()
        before = store.latest(code, 'investor_estimate', previous)
        return 'investor_estimate', 'derived', seen, [
            (today, slot, figures) for slot, figures in estimate_rows(rows, seen, session['open'], before)]

    def intraday(code):
        rows = fetch('program-trade-by-stock', 'FHPPG04650101', 'output',
                     FID_COND_MRKT_DIV_CODE='J', FID_INPUT_ISCD=code)
        seen = clock()
        return 'program_intraday', 'derived', seen, program_time_rows(rows, seen)

    def investors(code):
        rows = fetch('investor-trade-by-stock-daily', 'FHPTJ04160001', 'output2', FID_COND_MRKT_DIV_CODE='J',
                     FID_INPUT_ISCD=code, FID_INPUT_DATE_1=until.replace('-', ''), FID_ORG_ADJ_PRC='0',
                     FID_ETC_CLS_CODE='')
        return 'investor_daily', 'broker', clock(), investor_rows(rows, until)

    def programs(code):
        rows = fetch('program-trade-by-stock-daily', 'FHPPG04650201', 'output', FID_COND_MRKT_DIV_CODE='J',
                     FID_INPUT_ISCD=code, FID_INPUT_DATE_1=until.replace('-', ''))
        return 'program_daily', 'broker', clock(), program_day_rows(rows, until)

    until = previous if hm < session['open'] else today
    if hm < session['open']:
        jobs = [investors, programs]                # Revisions of the previous day.
    elif hm < settled:
        jobs = [intraday] + [estimate]*(hm >= max(ROUNDS['1'], session['open']))
    else:
        jobs = [investors, programs, intraday]

    failed = 0
    for code in symbols:
        for job in jobs:
            try:
                series, basis, seen, rows = job(code)
                if not rows:
                    raise Unpublished('no figures')
                store.add(code, series, rows, seen, basis)
                note = f'{len(rows)} stored'
            except Unpublished as exc:
                note = f'not published ({exc})'
            except (h.KISHTTPError, h.BrokerRejected) as exc:
                failed, note = failed+1, 'refused '+h.broker_code(exc.code)
            except (ValueError, KeyError, TypeError, AttributeError) as exc:
                failed, note = failed+1, 'failed '+type(exc).__name__
            print(f'flows: {code} {job.__name__} {note}', flush=True)
    return failed
