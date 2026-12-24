"""Index closes, investor flow and foreign ownership for the R5 packet, kept beside the watchlist prices in DB1.

prism-watch-sync collects them once each morning before the open. By then the broker shows the final figures of the
previous session: its investor figures still change after the 15:45 round. Rows are only added, never changed.
"""
from datetime import date, timedelta
from decimal import Decimal

from mi_service.store import instant, local_day, now
from tools import swing_feed_flow as flows

INDICES = dict(KOSPI='0001', KOSDAQ='1001')
HELD = ('foreignQty', 'institutionQty', 'individualQty')


def positive(row, name, until):
    value = str(row[name]).strip()
    if Decimal(value) <= 0:
        raise ValueError(name)
    return flows.day_of(row, until), value


def indices(fetch, ticker, until):
    """The broker returns at most 50 sessions at once. Two requests cover the 61 that R5 needs."""
    out = []
    for name, code in INDICES.items():
        for back in (0, 70):
            end = date.fromisoformat(until)-timedelta(days=back)
            rows = fetch('inquire-daily-indexchartprice', 'FHKUP03500100', 'output2', FID_COND_MRKT_DIV_CODE='U',
                         FID_INPUT_ISCD=code, FID_INPUT_DATE_1=f'{end-timedelta(days=69):%Y%m%d}',
                         FID_INPUT_DATE_2=f'{end:%Y%m%d}', FID_PERIOD_DIV_CODE='D')
            out += [(name, 'close', *positive(row, 'bstp_nmix_prpr', until)) for row in rows]
    return out


def investors(fetch, ticker, until):
    rows = fetch('investor-trade-by-stock-daily', 'FHPTJ04160001', 'output2', FID_COND_MRKT_DIV_CODE='J',
                 FID_INPUT_ISCD=ticker, FID_INPUT_DATE_1=until.replace('-', ''), FID_ORG_ADJ_PRC='0', FID_ETC_CLS_CODE='')
    return [(ticker, item, day, str(figures[item])) for day, _, figures in flows.investor_rows(rows, until)
            for item in HELD if figures[item] is not None]


def ownership(fetch, ticker, until):
    # The last 30 sessions. In the morning a row of the coming session may already be there.
    rows = fetch('inquire-daily-price', 'FHKST01010400', 'output', FID_COND_MRKT_DIV_CODE='J', FID_INPUT_ISCD=ticker,
                 FID_PERIOD_DIV_CODE='D', FID_ORG_ADJ_PRC='0')
    return [(ticker, 'foreignPct', *positive(row, 'hts_frgn_ehrt', until)) for row in rows
            if row['stck_bsop_date'] <= until.replace('-', '')]


def collect(store, fetch, ticker, until):
    """Ask for each part, a second time if it failed. Returns the names of the parts that failed twice."""
    failed = []
    for job in (indices, investors, ownership):
        for last in (False, True):
            try:
                keep(store, job(fetch, ticker, until), until)
                break
            except Exception as exc:
                print('input failed', job.__name__, type(exc).__name__, flush=True)
                if last:
                    failed.append(job.__name__)
    return failed


def keep(store, rows, until):
    """Add new and changed values. The last session is always added: that shows it was looked at again."""
    if not any(day == until for _, _, day, _ in rows):
        raise ValueError('not published')
    seen = now()
    with store.write() as db:
        db.execute("""CREATE TABLE IF NOT EXISTS watch_inputs(symbol TEXT,item TEXT,day TEXT,received TEXT,
                      value TEXT NOT NULL,PRIMARY KEY(symbol,item,day,received))""")
        for symbol, item, day, value in rows:
            old = db.execute("""SELECT value FROM watch_inputs WHERE symbol=? AND item=? AND day=?
                                ORDER BY received DESC LIMIT 1""", (symbol, item, day)).fetchone()
            if day == until or old is None or old[0] != value:
                db.execute('INSERT INTO watch_inputs VALUES(?,?,?,?,?)', (symbol, item, day, seen, value))


def read(store, symbol, item, previous, at):
    """{day: value} as known at `at`, or {} when `previous` was not collected again on a later day."""
    with store.read() as db:
        if not db.execute("SELECT 1 FROM sqlite_schema WHERE name='watch_inputs'").fetchone():
            return {}
        rows = db.execute("""SELECT day,value,received FROM watch_inputs WHERE symbol=? AND item=? AND day<=?
                             AND received<=? ORDER BY received""",
                          (symbol, item, previous, instant(at.isoformat()))).fetchall()
    if not any(row['day'] == previous and local_day(row['received']) > previous for row in rows):
        return {}
    return {row['day']: row['value'] for row in rows}
