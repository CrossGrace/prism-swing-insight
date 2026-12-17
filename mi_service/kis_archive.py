"""Offline importer for the audited WS0018 KIS warm-up, never a quote client."""
from contextlib import closing
import hashlib
import sqlite3

from .providers import Job, normalize, receipt
from .store import connect, decode, instant, lane, local_day, now, put, require

# Only this reviewed snapshot, including the original page receipts, is authorized.
SNAPSHOT = "486062f37670fda7a0244133366cc68ffa3f2dac20e709eb592c3df13788e175"
# XKRX 5.3.1.2, 2026-03-19 through 09-10, excluding the corrected July 17 closure.
CALENDAR = "116432a07e759b2cddb3daa651ada71e93668e824116da7a44a32ab01d4bdf8d"


def series(db, manifest, code, at):
    index = code != "010060"
    prefix = "index_" if index else ""
    entity = "INDEX." + manifest["series_key"] if index else "KR.010060"
    basis = "index_reported" if index else "unadjusted"
    sessions = manifest["session_dates_json"]
    require(hashlib.sha256(sessions.encode()).hexdigest() == CALENDAR)
    dates = decode(sessions)
    require(len(dates) == manifest["readback_count"] == 120 and
            manifest["source"] == "KIS OpenAPI" and manifest["cutoff_exclusive"] == "2026-09-11")
    if index:
        require(manifest["coverage_status"] == "complete" and manifest["kis_input_code"] == code
                and manifest["adjustment_flag"] == "not_applicable")
    else:
        require(manifest["readback_status"] == "verified" and manifest["ticker"] == code
                and manifest["fid_org_adj_prc"] == "1")
    readback = instant(manifest["readback_at_kst"])
    require(readback <= at)
    run = (manifest["run_id"],)
    pages = {}
    for page in db.execute(f"SELECT * FROM {prefix}api_receipts WHERE run_id=?", run):
        params = decode(page["request_params_json"])
        require(params["FID_INPUT_ISCD"] == code and params["FID_PERIOD_DIV_CODE"] == "D"
                and page["endpoint"] == manifest["endpoint"] and page["tr_id"] == manifest["tr_id"])
        received = instant(page["received_at_kst"])
        require(instant(page["requested_at_kst"]) <= received <= readback)
        returned = decode(page["returned_dates_json"])
        require(len(returned) == page["row_count"])
        for d in returned:
            require(d not in pages)
            pages[d] = (page["receipt_id"], received)
    require(sorted(pages) == dates)
    rows = list(db.execute(f"SELECT * FROM {prefix}daily_bars WHERE run_id=? ORDER BY observation_date", run))
    require([r["observation_date"] for r in rows] == dates)
    for i, row in enumerate(rows):
        d = dates[i]
        received = instant(row["received_at_kst"])
        require(pages[d] == (row["receipt_id"], received) and d < local_day(received))
        require(all(row[k] == manifest[k] for k in ("source", "endpoint", "tr_id", "price_basis")))
        require(row["volume"] is not None and (not index or row["volume_status"] == "reported"))
        job = Job("ohlcv", entity, d, SNAPSHOT, "1d")
        job.validate()
        session = dict(calendar_source="XKRX", calendar_revision=CALENDAR,
                       calendar_quality="complete", sequence=i)
        body = dict(entity=entity, day=d, slot="1d", provider="KIS", price_basis=basis,
                    session=session, volume_status="reported",
                    ohlcv=[row[k] for k in ("open_price", "high_price", "low_price", "close_price", "volume")])
        _, _, _, payload = normalize(job, body)
        yield job, received, payload


def import_kis(root, path):
    require(path.is_file() and not path.is_symlink())
    with path.open("rb") as stream:
        raw = stream.read(1024 * 1024)
    require(hashlib.sha256(raw).hexdigest() == SNAPSHOT)
    with closing(sqlite3.connect(":memory:")) as src:
        src.deserialize(raw)
        src.row_factory = sqlite3.Row
        src.execute("PRAGMA query_only=ON")
        require(src.execute("PRAGMA integrity_check").fetchone()[0] == "ok")
        require(not src.execute("PRAGMA foreign_key_check").fetchone())
        stock, = src.execute("SELECT * FROM collection_manifest")
        indices = {m["series_key"]: m for m in src.execute("SELECT * FROM index_collection_runs")}
        checked = now()
        rows = [item for manifest, code in ((stock, "010060"), (indices["KOSPI"], "0001"),
                                             (indices["KOSDAQ"], "1001"))
                for item in series(src, manifest, code, checked)]
    with connect(root, write=True) as db, db:
        require(lane(db) == "archive")
        db.execute("BEGIN IMMEDIATE")
        at = now()
        require(checked <= at)
        inserted = 0
        for job, received, payload in rows:
            if put(db, "series", job.target, job.date, job.source, SNAPSHOT, "late",
                   received, at, payload, job.slot):
                receipt(db, job, "complete", "archive_import", at=at)
                inserted += 1
        require(inserted in (0, len(rows)))
        verified = db.execute("""SELECT count(*) FROM series s WHERE vintage=? AND source='ohlcv'
            AND origin='late' AND EXISTS (SELECT 1 FROM receipts r WHERE r.vintage=s.vintage
              AND r.source=s.source AND r.day=s.day AND r.target=s.entity||'/1d'
              AND r.status='complete' AND r.at=s.available)""", (SNAPSHOT,)).fetchone()[0]
        require(verified == len(rows))
        return dict(inserted=inserted, verified=len(rows), snapshot=SNAPSHOT)
