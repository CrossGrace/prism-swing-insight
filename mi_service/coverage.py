"""Read-only KST cutoff snapshot. A provider receipt is not a compiled pair."""
import json
from datetime import date, datetime

from .delivery import OCI
from .imports import FRED
from .research import CLOSE, GROUPS, MONTHLY
from .store import day, decode, instant, lane, local_day, minute_event


def known(value, cutoff):
    """Precision matters here. SQLite date functions round sub-millisecond times."""
    if isinstance(value, list):
        return all(known(item, cutoff) for item in value)
    if not isinstance(value, dict):
        return True
    for key, item in value.items():
        if item is None:
            continue
        name = key.lower().replace("_", "")
        if name in {"publishedat", "receivedat", "observedat", "availableat", "capturedat",
                    "collectedat", "insertedat", "generatedat", "updatedat", "lastupdatedat",
                    "announcedat", "reviewedreleaseat", "requestcutoff", "asof", "timestamp",
                    "windowstart", "windowend", "windowstartat", "windowendat", "closeat",
                    "observationat", "observationtime", "startat", "endat", "barend", "barstart",
                    "observationwindowend", "observationwindowstart", "windowfrom", "windowto",
                    "periodend", "periodstart", "observedthrough", "cutoffat"}:
            if instant(item) > cutoff:
                return False
        if name in {"observationdate", "realtimestart", "reportdate", "date", "publisheddate", "lastupdated"}:
            if day(item) > local_day(cutoff):
                return False
            if name in {"date", "publisheddate", "lastupdated"} and not (
                    name != "lastupdated" and value.get("publishedAt")):
                if instant(item + "T23:59:59.999999Z") > cutoff:
                    return False
        if not known(item, cutoff):
            return False
    return True


def eligible(raw, captured, available, slot, date_key):
    try:
        if slot.startswith("1m:") and minute_event(date_key, slot) > captured:
            return False
        return known(decode(raw), available)
    except (ValueError, TypeError, OverflowError, RecursionError):
        return False


# Fixed SQL fragment shared by all projections, before ordering and LIMIT.
VISIBLE = """captured<=available AND available<=:cut AND inserted<=:cut
             AND coverage_known(payload,captured,available,slot,day)"""


def age(cut, at):
    return int((datetime.fromisoformat(cut) - datetime.fromisoformat(at)).total_seconds())


def receipt_origin(report, received, fixture):
    if fixture:
        return "fixture"
    # Receipt timing is not proof of publication, contemporaneous use or a sealed pair.
    return "late" if received >= instant(report + "T09:00:00+09:00") else "receipt"


def coverage(db, today, cut):
    db.create_function("coverage_known", 5, eligible, deterministic=True)
    tables = {r[0] for r in db.execute("""SELECT name FROM sqlite_master WHERE type='table'
        AND name IN ('daily_calendar_v1','daily_attempt_v1','daily_sections_v1','receipt_delivery_v1')""")}
    calendar = None
    if "daily_calendar_v1" in tables:
        calendar = db.execute("""SELECT * FROM daily_calendar_v1 WHERE day=? AND checked<=?
                                 ORDER BY checked DESC LIMIT 1""", (today, cut)).fetchone()
    session = dict(calendar) if calendar else {}
    due = session.get("due")
    plan = ("unknown" if not calendar else "closed" if not due else
            "not_due" if cut < due else "due")
    fixture = lane(db) == "fixture"
    feeds = {}

    def attempt(target):
        row = db.execute("""SELECT seq,status,reason,at FROM receipts
            WHERE source='daily.v1' AND target=? AND day=? AND at<=? ORDER BY seq DESC LIMIT 1""",
                         (target, today, cut)).fetchone()
        return dict(row) if row else {"status": "no_run"}

    def feed(target, cadence):
        last = attempt(target)
        return dict(cadence=cadence, collection=last["status"], attempt=last,
                    collectionPlan=plan, lastKnown=None)

    def keep(entry, observed, captured, available, source, origin, **metadata):
        if observed > today or captured > available or available > cut:
            return
        old = entry["lastKnown"]
        if old and (old["observationDate"], old["availableAt"]) >= (observed, available):
            return
        entry["lastKnown"] = dict(observationDate=observed, capturedAt=captured, availableAt=available,
                                  ageSeconds=age(cut, available), captureAgeSeconds=age(cut, captured),
                                  observationAgeDays=(date.fromisoformat(today) - date.fromisoformat(observed)).days,
                                  source=source, origin=origin, **metadata)

    def cached(target):
        if "daily_attempt_v1" not in tables:
            return []
        extra = "daily_sections_v1" in tables and target in GROUPS
        partial = "LEFT JOIN daily_sections_v1 s USING(seq)" if extra else ""
        payload = "CASE WHEN r.status='complete' THEN d.payload ELSE s.sections END" if extra else "d.payload"
        state = "(r.status='complete' OR s.seq IS NOT NULL)" if extra else "r.status='complete'"
        match = "" if target not in FRED else """
            AND json_extract(d.payload,'$.capturedAt')=d.received_at
            AND json_extract(d.payload,'$.id')=r.target
            AND json_extract(d.payload,'$.source')='FRED'"""
        return db.execute(f"""SELECT r.seq,r.day,r.at,d.received_at,{payload} AS body
            FROM receipts r JOIN daily_attempt_v1 d USING(seq) {partial}
            WHERE r.source='daily.v1' AND r.target=? AND r.day<=? AND r.at<=?
            AND d.received_at<=r.at AND {state} {match}
            AND coverage_known({payload},d.received_at,d.received_at,'daily',r.day)
            ORDER BY r.day DESC,r.seq DESC LIMIT 32""", (target, today, cut))

    def series(entity):
        return db.execute(f"""SELECT * FROM series WHERE entity=:entity AND day<=:today AND slot='1d'
            AND {VISIBLE} AND quality IN ('complete','partial')
            ORDER BY day DESC,available DESC,captured DESC,inserted DESC,rowid DESC LIMIT 32""",
                          dict(entity=entity, today=today, cut=cut))

    for key in sorted(FRED):
        entity = "FRED." + key
        entry = feeds[entity] = feed(key, "us_close" if key in CLOSE else
                                     "monthly" if key in MONTHLY else "provider_calendar")
        entry["release"] = None
        if "receipt_delivery_v1" in tables:
            row = db.execute("""SELECT r.day,r.vintage,r.status,r.at,d.due_at,d.announced_at,d.received_at
                FROM receipts r JOIN receipt_delivery_v1 d USING(seq)
                WHERE d.kind='fred' AND d.entity=? AND r.at<=? AND r.day<=?
                AND (d.received_at IS NULL OR d.received_at<=r.at)
                AND (d.announced_at IS NULL OR d.announced_at<=coalesce(d.received_at,r.at))
                ORDER BY r.seq DESC LIMIT 1""", (entity, cut, today)).fetchone()
            if row:
                release = entry["release"] = dict(row, state=(
                    "announced" if row["announced_at"] else "unknown" if not row["due_at"] else
                    "not_due" if cut < row["due_at"] else "due"))
                release["pending"] = (release["state"] in ("due", "announced")
                                      and row["status"] != "complete")
        for row in cached(key):
            point = json.loads(row["body"])
            keep(entry, point["observationDate"], row["received_at"], row["at"], "FRED",
                 receipt_origin(row["day"], row["received_at"], fixture),
                 seq=row["seq"], value=point["value"],
                 reportDate=row["day"], receiptAt=row["at"],
                 vintage=point["realtime_start"], publishedAt=None)
        for row in series(entity):
            point = json.loads(row["payload"])
            # Pair compilation copies previously received points. Don't reset
            # availability or replace their supplier vintage with a pair hash.
            if row["source"] == "DAILY" and entry["lastKnown"] and (
                    entry["lastKnown"]["capturedAt"] == row["captured"]
                    and entry["lastKnown"]["observationDate"] == row["day"]):
                continue
            if row["quality"] == "complete" and point.get("value") is not None:
                keep(entry, row["day"], row["captured"], row["available"], row["source"],
                     row["origin"], id=row["id"], value=point["value"], vintage=row["vintage"],
                     publishedAt=point.get("publishedAt"))
        if key in CLOSE:
            expected = entry["expectedDay"] = session.get("us_session")
            last = entry["lastKnown"]
            entry["closeState"] = ("unknown" if not expected else "not_due" if cut < session["us_close"]
                                   else "unavailable" if not last else "current"
                                   if last["observationDate"] == expected else "different_session")

    for target, names in GROUPS.items():
        entries = {name: feed(target, "daily_section") for name in names}
        for row in cached(target):
            origin = "late" if row["at"] >= instant(row["day"]+"T09:00:00+09:00") else "reconstructed"
            for section in json.loads(row["body"]):
                key = section["id"]
                keep(entries[key], row["day"], row["received_at"], row["at"], "Perplexity",
                     "fixture" if fixture else origin, seq=row["seq"],
                     text=section.get("text") or section.get("summary"), sources=section["sources"])
        for row in db.execute(f"""SELECT * FROM summary WHERE entity=:entity AND day<=:today AND {VISIBLE}
                AND quality IN ('complete','partial') ORDER BY day DESC,available DESC,captured DESC,inserted DESC,rowid DESC LIMIT 32""",
                              dict(entity=target, today=today, cut=cut)):
            content = json.loads(row["payload"]).get("content")
            if isinstance(content, dict):
                content = content.get("items")
            if isinstance(content, list):
                for section in content:
                    if isinstance(section, dict) and section.get("id") in entries and section.get("sources"):
                        value = section.get("text") or section.get("summary")
                        if isinstance(value, str) and value.strip():
                            keep(entries[section["id"]], row["day"], row["captured"], row["available"],
                                 row["source"], row["origin"], id=row["id"], text=value,
                                 sources=section["sources"])
        for name, entry in entries.items():
            entry["presentToday"] = bool(entry["lastKnown"] and entry["lastKnown"]["observationDate"] == today)
            feeds[target+"."+name] = entry

    for entity in ("INDEX.KOSPI", "INDEX.KOSDAQ", OCI):
        basis = "unadjusted" if entity == OCI else "index_reported"
        close = session.get("market_close")
        entry = feeds[entity] = dict(cadence="krx_close", lastKnown=None, priceBasis=basis,
                                      closeState="unknown" if not close else "not_due" if cut < close else "closed")
        for row in series(entity):
            bar = json.loads(row["payload"])
            if row["source"] != "ohlcv" or bar.get("provider") != "KIS" or bar.get("price_basis") != basis:
                continue
            # #93/#94 own finality verification and indicator calculation.
            if row["quality"] == "partial" or "daily_finality" in bar or row["day"] == today:
                meta = bar.get("daily_finality")
                entry.setdefault("pendingBar", dict(day=row["day"], id=row["id"], availableAt=row["available"],
                                                     capturedAt=row["captured"], origin=row["origin"],
                                                     quality=row["quality"], provider="KIS", source="ohlcv",
                                                     finality=meta.get("status") if isinstance(meta, dict)
                                                     else "uncertified"))
                continue
            keep(entry, row["day"], row["captured"], row["available"], row["source"],
                 row["origin"], id=row["id"], provider="KIS", vintage=row["vintage"])
        entry["currentBarReceived"] = entry.get("pendingBar", {}).get("day") == today
    minute = db.execute(f"""SELECT id,day,slot,origin,quality,captured,available FROM series
        WHERE entity=:entity AND source='ohlcv' AND day<=:today AND slot LIKE '1m:%' AND {VISIBLE}
        AND quality IN ('complete','partial') AND json_extract(payload,'$.provider')='KIS'
        AND json_extract(payload,'$.price_basis')='unadjusted'
        ORDER BY day DESC,slot DESC,available DESC,captured DESC,inserted DESC,rowid DESC LIMIT 1""",
                        dict(entity=OCI, today=today, cut=cut)).fetchone()
    feeds[OCI]["lastMinuteLabel"] = dict(minute) if minute else None
    return dict(calendar=session, collectionPlan=plan, pair=attempt("pair"), lookbackRows=32,
                decisionEligible=False, feeds=feeds)
