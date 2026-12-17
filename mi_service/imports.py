"""Read only unsealed editorial exports and KR local session arrays."""
import json
import re
from urllib.parse import urlsplit

from .store import bar, day, digest, instant, lane, local_day, minute_event, now, put, require, token

FRED = {"NASDAQCOM", "SP500", "DEXKOUS", "DGS2", "DGS10", "VIXCLS",
        "CPIAUCSL", "UNRATE", "DFEDTARU"}


def check_tree(value, fixture, times):
    if isinstance(value, list):
        for item in value:
            check_tree(item, fixture, times)
    if not isinstance(value, dict):
        return
    for key, item in value.items():
        name = key.lower().replace("_", "")
        require(name not in {"intakeid", "snapshotid", "snapshotsha256", "packetid", "packetsha256",
                             "receiptid", "runids", "dispatchat", "sealed", "pit", "observed",
                             "apikey", "token", "authorization", "secret", "password"})
        if name in {"sourceclass", "mode", "origin", "source", "provider", "lane"}:
            if isinstance(item, str):
                item = item.strip().lower()
            require(item not in ("observed", "direct_capture"))
            require(fixture or item not in ("fixture", "synthetic", "simulation", "mock"))
        if name in {"fixture", "synthetic", "mock", "simulation"}:
            require(fixture or not item)
        if name == "url":
            url = urlsplit(item)
            require(url.scheme == "https" and url.hostname and not url.username and not url.password)
            require(len(item) <= 2048 and not re.search(
                r"(?i)(?:key|token|secret|signature|authorization)=", url.query))
        if item is not None and name in {"availableat", "generatedat", "publishedat", "lastupdatedat",
                                         "observedat", "capturedat", "collectedat"}:
            times.append(instant(item))
        if name == "observationdate" and item is not None and value.get("observedAt"):
            require(day(item) <= local_day(instant(value["observedAt"])))
        elif item is not None and name in {"date", "observationdate", "publisheddate", "lastupdated"}:
            times.append(instant(day(item) + "T23:59:59.999999+00:00"))
        check_tree(item, fixture, times)


def reconstructed(row):
    if isinstance(row, list):
        return any(map(reconstructed, row))
    if not isinstance(row, dict):
        return False
    return (row.get("reconstructed") or row.get("backfilled") or row.get("historicalOnly")
            or row.get("availabilityBasis") == "reconstructed_close_history"
            or any(row.get(key) in ("restored", "backfill", "reconstructed")
                   for key in ("sourceClass", "source_class", "origin"))
            or row.get("mode") in ("retrospective", "backfill")
            or any(map(reconstructed, row.values())))


def editorial(db, row, fixture, *, received_at=None):
    phase = row["phase"]
    require(phase in ("late", "reconstructed", "preopen"))
    stamp = instant(row.get("collected_at") or row["captured_at"])
    times = [stamp]
    check_tree(row, fixture, times)
    date_key = day(row["report_date"])
    version = digest(row)
    stock = "ticker" in row
    if stock:
        require(re.fullmatch("[0-9]{6}", row["ticker"]))
    entity = "KR." + token(row["ticker"]) if stock else "GLOBAL"
    data = row["sections" if stock else "indicators"]
    require(isinstance(data, list))
    if not stock:
        require(len({token(item["id"]) for item in data}) == len(data))
        for item in data:
            if item.get("observationDate") is not None:
                require(day(item["observationDate"]) <= date_key)
            # DAILY FRED vintages only specify a calendar date.
            if item.get("id") in FRED and item.get("vintage") is not None:
                times.append(instant(day(item["vintage"]) + "T23:59:59.999999+00:00"))
    if received_at is not None:
        require(max(times) <= received_at)
        times.append(received_at)
    available = max(times)

    def provenance(value):
        if fixture:
            return "fixture"
        return "late" if phase == "late" and not reconstructed(value) else "reconstructed"

    combined = provenance(row)
    metadata = {k: v for k, v in row.items() if k not in ("indicators", "executive_summary")}
    summary = data if stock else row.get("executive_summary")
    quality = "complete"
    if row.get("failed") or row.get("status") in ("failed", "error"):
        quality = "error"
    elif not data or row.get("status") == "missing":
        quality = "missing"
    elif row.get("partial") or row.get("status") == "partial" or any(
            (not i.get("summary") or not i.get("sources")) if stock else
            (i.get("value") is None or i.get("status") in ("missing", "error")) for i in data):
        quality = "partial"

    def save(kind, target, payload, when=date_key, slot="daily", origin=combined):
        return put(db, kind, target, when, "DAILY", version, origin, stamp,
                   available, payload, slot, quality)

    count = save("stock" if stock else "market", entity,
                 {"phase": phase, "provider": row.get("provider"),
                  "stage": row.get("stage"), "sections" if stock else "indicators": data})
    if summary:
        count += save("summary", entity, {"phase": phase, "content": summary})
    if not stock and quality in ("complete", "partial"):
        for item in data:
            if (item["id"] in FRED and "FRED" in item.get("source", "")
                    and item.get("status") not in ("missing", "error")
                    and type(item.get("value")) in (float, int) and item.get("observationDate")):
                count += save("series", "FRED." + item["id"], item, day(item["observationDate"]),
                              "1d", provenance([metadata, item]))
    return count


def sessions(db, obj, fixture):
    require(obj["version"] == 1 and re.fullmatch("[0-9]{6}", obj["ticker"]))
    check_tree(obj, fixture, [])
    entity = "KR." + obj["ticker"]
    origin = "fixture" if fixture else "reconstructed"
    stamp = now()
    count = 0
    seen = set()
    for date_key, rows in obj["sessions"]:
        require(date_key not in seen)
        seen.add(date_key)
        require(day(date_key) <= local_day(stamp) and len(rows) <= 1440)
        values = {}
        for t, *ohlcv in rows:
            require(t not in values and minute_event(date_key, "1m:" + t) <= stamp)
            values[t] = bar(ohlcv)
        for t, value in sorted(values.items()):
            count += put(db, "series", entity, date_key, "sessions.v1", digest(value),
                         origin, stamp, stamp, value, "1m:" + t)
        if values:
            # Rebuild from the union of old and newly supplied minutes. A
            # delta file alone is never a replacement for a full session.
            stored = db.execute("""SELECT slot,payload FROM series WHERE entity=? AND day=?
                AND source='sessions.v1' AND slot LIKE '1m:%' ORDER BY inserted,rowid""",
                                (entity, date_key))
            values = {r["slot"][3:]: json.loads(r["payload"]) for r in stored}
            bars = [values[t] for t in sorted(values)]
            daily = bar([bars[0]["open"], max(b["high"] for b in bars),
                         min(b["low"] for b in bars), bars[-1]["close"],
                         sum(b["volume"] for b in bars)])
            daily["minutes"] = len(bars)
            daily["first"] = min(values)
            daily["last"] = max(values)
            daily["coverage"] = "calendar_unverified"
            count += put(db, "series", entity, date_key, "sessions.v1", digest(values),
                         origin, stamp, stamp, daily, "1d", "partial")
    return count


def ingest(db, obj, fixture=True):
    require((lane(db) == "fixture") == fixture)
    with db:
        if isinstance(obj, list):
            count = sum(editorial(db, row, fixture) for row in obj)
            source = "DAILY"
        else:
            count = sessions(db, obj, fixture)
            source = "sessions.v1"
        key = digest(obj)
        stamp = now()
        db.execute("""INSERT INTO receipts(job,source,target,day,vintage,at,status,reason,units)
            VALUES (?,?,?,?,?,?,?,?,0)""", (key, source, "import", local_day(stamp), key,
                                             stamp, "complete", f"inserted_{count}"))
        return count
