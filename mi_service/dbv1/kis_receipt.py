"""Offline OCI daily page import. Trust is provisioned at archive creation only."""
import argparse
from datetime import datetime
from pathlib import Path

from ..store import day, decode, digest, encode, local_day
from .bls_cpi import private, sha
from .core import Fault, Store, check, quality, stamp
from .intake import FIELDS, candle, preserve

SYMBOL = '010060'
WIRE = ('stck_oprc','stck_hgpr','stck_lwpr','stck_clpr','acml_vol')
# KIS flng_cls_code: ordinary, year-end ex-dividend and interim ex-dividend days. Prices are real, unadjusted trades.
TRADED = ('00','02','05')


def _page(root, page, pins, now):
    check(type(page) is int and 1 <= page <= 99, 'PAGE')
    journal = private(root/'receipts.jsonl', 65536)
    result = private(root/'result.json')
    # The response omits FID_ORG_ADJ_PRC. Bind the independently reviewed
    # request implementation to this exact journal and result, never execute it.
    pin = dict(collector=sha(private(root/'collect.py', 65536)), journal=sha(journal),
               result=sha(result), page=page, symbol=SYMBOL, FID_ORG_ADJ_PRC='1')
    check(isinstance(pins,list) and pin in pins, 'UNTRUSTED_CAPTURE')
    summary = decode(result)
    check(summary['symbol']==SYMBOL and summary['basis']=='unadjusted'
          and summary['status']=='capture_complete_calendar_validation_pending', 'CAPTURE')
    records = [decode(line) for line in journal.splitlines()]
    pages = [r for r in records if r['phase']=='daily_market_data']
    check(page <= len(pages)==summary['pages'] and all(type(r['id']) is int for r in pages) and
          [r['id'] for r in pages]==list(range(1,len(pages)+1)), 'PAGES')
    rec = pages[page-1]
    requested, seen = stamp(rec['requested_at']), stamp(rec['received_at'])
    check(requested <= seen <= now and day(rec['start']) <= day(rec['end'])
          <= day(summary['cutoff_close_day']) < local_day(requested), 'RECEIPT_CLOCK')
    wire = private(root/f'page-{page:02}.json', 524288)
    check(sha(wire)==rec['sha256'], 'WIRE_HASH')
    body = decode(wire)
    check(rec['http']==200 and body['rt_cd']=='0' and body['msg_cd']==rec['provider_code']=='MCA00000'
          and body['output1']['stck_shrn_iscd']==SYMBOL and isinstance(body['output2'],list)
          and type(rec['rows']) is int and 1 <= len(body['output2'])==rec['rows'] <= 100, 'RESPONSE')
    return pin, rec, requested, seen, body, wire


def _rows(store, rec, requested, seen, body):
    dates = set()
    for raw in body['output2']:
        d = datetime.strptime(raw['stck_bsop_date'], '%Y%m%d').date().isoformat()
        check(d.replace('-','')==raw['stck_bsop_date'] and rec['start']<=d<=rec['end']
              and d not in dates, 'SESSION_DATE')
        dates.add(d)
        check(raw['flng_cls_code'] in TRADED
              and (raw['prtt_rate'],raw['mod_yn'],raw.get('revl_issu_reas',''))==('0.00','N','')
              and all(isinstance(raw[k],str) and raw[k].isascii() and raw[k].isdigit()
                      and 0 < len(raw[k]) <= 20 and int(raw[k]) > 0 for k in WIRE), 'UNCONFIRMED')
        # The caller verifies prior-day history or a directly matched closing auction.
        item = dict(symbol=SYMBOL, interval='1d', basis='unadjusted', date=d,
                    revision=digest([digest(raw),seen]), confirmed=True, status='traded',
                    **dict(zip(FIELDS, (raw[k] for k in WIRE))))
        yield raw, candle(store, item, {'symbols':[SYMBOL]}, requested)


def import_page(store, directory, page):
    """Validate even on replay. The whole page commits or nothing does."""
    with store.write() as db:
        return _import(store, db, directory, page, None)


def _import(store, db, directory, page, cutoff):
    cfg = decode(db.execute('SELECT calendar FROM db1_config').fetchone()[0])
    check(digest(cfg)==store.rev and SYMBOL in cfg.get('symbols',[SYMBOL]), 'CONFIG')
    pins = cfg.get('kis_receipts')
    check(pins, 'RECEIPT_DISABLED')
    started = store.clock()
    try:
        pin, rec, requested, seen, body, wire = _page(Path(directory), page, pins, started)
        # Nothing else confirms an old flagged day. A dated, price-free revision prevents fallback to an older quote.
        rows = [(raw, (*row[:6], None, 0) if raw['flng_cls_code']=='02' else row)
                for raw,row in _rows(store, rec, requested, seen, body)]
        # A backfill can arrive later. Limit bar ends without moving receipt or write clocks.
        check(cutoff is None or all(row[3] <= cutoff for _,row in rows), 'RECEIPT_CUTOFF')
    except (KeyError,TypeError,ValueError,OSError,AttributeError) as exc:
        raise Fault('INVALID_CAPTURE') from exc
    request = dict(mode='kis-receipt.v1', calendar=store.rev, pin=pin, receipt=rec)
    return _insert_page(store, db, request, page, started, seen, body, wire, rows)


def _insert_page(store, db, request, page, started, seen, body, wire, rows):
    """Shared storage after independent historical or direct source validation."""
    rec = request['receipt']
    run = digest(request)
    quarantined = sum(not row[7] for _,row in rows)
    ordinary = len(rows) - quarantined
    if db.execute('SELECT 1 FROM db1_runs WHERE id=?',(run,)).fetchone():
        return dict(run=run, inserted=0, duplicates=ordinary, quarantined=quarantined)
    db.execute("INSERT INTO db1_runs VALUES(?,?,?,'RUNNING',1,NULL,?,NULL,NULL)",
               (run,'receipt-'+run,encode(request),started))
    preserve(db,run,'kis',page,seen,body,None)
    # Keep the existing normalized page link and the exact verified UTF-8 response.
    db.execute('INSERT OR IGNORE INTO db1_responses VALUES(?,?)',
               (rec['sha256'],wire.decode('utf-8')))
    added = 0
    for raw, row in rows:
        natural, rev = encode(row[:5]), digest(raw)
        key = digest(['kis',natural,row[5],rev,'receipt'])
        prior = db.execute("""SELECT id FROM db1_bars WHERE symbol=? AND interval='1d'
                              AND end=? AND available=? AND origin='receipt'""",
                           (SYMBOL,row[3],seen)).fetchone()
        if prior:
            check(prior[0]==key, 'RECEIPT_CONFLICT')
        else:
            db.execute("""INSERT INTO db1_raw VALUES(?,'kis',?,?,?,?,NULL,?,?,'receipt')""",
                       (key,natural,row[5],rev,encode(raw),seen,seen))
            db.execute("INSERT INTO db1_bars VALUES(?,?,?,?,?,?,?,?,?,?,'receipt',?)",
                       (key,*row,seen,store.clock()))
            added += row[7]
        if not row[7]:
            quality(db,run,local_day(row[3]),store.clock(),error='KIS_FLNG_02',
                    raw_id=key, row_sha256=rev, page=page, wire_sha256=rec['sha256'])
        db.execute('INSERT INTO db1_inputs VALUES(?,?)',(run,key))
    finished = store.clock()
    status = 'PARTIAL' if quarantined else 'SUCCEEDED'
    db.execute("UPDATE db1_runs SET status=?,finished=? WHERE id=?", (status,finished,run))
    db.execute("INSERT INTO db1_history VALUES(?,1,?,?,NULL)",(run,finished,status))
    return dict(run=run, inserted=added, duplicates=ordinary-added, quarantined=quarantined)

def import_batch(store, lease, req, batch):
    """All paths and page numbers come from the private plan, never HTTP."""
    from .market import materialize
    check(req['mode']=='backfill' and req['sources']==['kis'] and req['symbols']==[SYMBOL],
          'RECEIPT_SCOPE')
    pages = batch['pages']
    check(isinstance(pages,list) and 1<=len(pages)<=99 and len(set(pages))==len(pages),'PAGE')
    counts = dict(inserted=0,duplicates=0,quarantined=0)
    with store.write(lease) as db:
        for page in pages:
            result = _import(store,db,batch['directory'],page,req['cutoff_at'])
            for k in counts:
                counts[k] += result[k]
        for interval in ('1d','1w'):
            materialize(store,db,SYMBOL,interval,store.clock(),'receipt')
        quality(db,lease[0],'KIS_RECEIPTS',store.clock(),attempt=lease[1],**counts)
    return counts


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('root')
    parser.add_argument('directory')
    parser.add_argument('page', type=int)
    args = parser.parse_args()
    print(encode(import_page(Store(args.root), args.directory, args.page)))
