"""Bounded, retrospective projection of a single MI read transaction."""
from bisect import bisect_left
from datetime import date, datetime, timedelta
import math
import re
import sqlite3
from time import monotonic
from urllib.parse import urlsplit

from .imports import FRED
from .store import day, decode, digest, instant, lane, local_day, minute_event, require, token, unsigned


# Keep only fields from the public, normalized MI payloads. In particular, never
# serialize provider responses, job reasons, request arguments or attempt bodies.
FIELDS = set("""
phase provider stage sections indicators content items summary text id name title sources url
date publishedAt observedAt observationDate capturedAt availableAt collectedAt generatedAt
windowStart windowEnd source status value unit vintage realtime_start series results snippet
filings open high low close volume priceBasis minutes first last coverage
""".split())
TIMES = set("""
availableat generatedat publishedat lastupdatedat observedat capturedat collectedat receivedat
insertedat updatedat announcedat windowstart windowend windowstartat windowendat asof timestamp
observationat observationtime startat endat barend barstart observationwindowend
observationwindowstart windowfrom windowto periodend periodstart observedthrough cutoffat
""".split())
SENSITIVE = re.compile(r"(?i)bearer\s|(?:secret|token|password|api[_-]?key|authorization)\s*[:=]|sk-[\w-]{12,}")
INVALID = (ValueError, TypeError, KeyError, OverflowError, RecursionError)


def project(value, cutoff, report, direct, depth=0):
    require(depth < 20)
    if isinstance(value, list):
        return [project(v, cutoff, report, direct, depth+1) for v in value]
    if not isinstance(value, dict):
        if isinstance(value, str):
            require(not SENSITIVE.search(value))
            if "://" in value:
                link = urlsplit(value)
                require(link.scheme == "https" and link.hostname and not link.username
                        and not link.password and not link.query and not link.fragment
                        and not re.search(r"[\s\\]", value))
        if isinstance(value, float):
            require(math.isfinite(value))
        return value
    for first, last in (("windowStart", "windowEnd"), ("window_start", "window_end"),
                        ("windowStartAt", "windowEndAt"), ("startAt", "endAt")):
        if first in value:
            require(instant(value[first]) <= instant(value[last]))
    out = {}
    for key, item in value.items():
        name = key.replace("_", "").lower()
        if item is not None:
            if name in TIMES or (name in ("start", "end") and isinstance(item, str)):
                require(instant(item) <= cutoff)
            if name in ("date", "observationdate", "reportdate", "publisheddate", "lastupdated",
                        "realtimestart") or (name == "vintage" and value.get("id") in FRED):
                stamp = day(item)
                if name != "realtimestart":
                    require(stamp <= report)
                precise = value.get({"observationdate": "observedAt", "date": "publishedAt"}.get(name))
                # A directly receipted WS0012 FRED point has a reference
                # period and vintage date, neither is a publication timestamp.
                if direct and value.get("source") == "FRED" and name in ("observationdate", "realtimestart"):
                    precise = value["capturedAt"]
                if precise:
                    require(stamp <= local_day(instant(precise)))
                elif name != "reportdate":
                    require(instant(stamp + "T23:59:59.999999Z") <= cutoff)
        if key in FIELDS or isinstance(item, (dict, list)):
            cleaned = project(item, cutoff, report, direct, depth+1)
            if key in FIELDS:
                out[key] = cleaned
    return out


def bounded(rows, maximum):
    for index, row in enumerate(rows):
        if index >= maximum:
            raise sqlite3.OperationalError("snapshot scan limit")
        yield row


class Receipts:
    """Index only visible completions. Future receipts cannot affect eligibility."""

    def __init__(self, db, tables, today, cut):
        self.remaining = 16 * 1024 * 1024
        self.jobs = {}
        self.imports = {}
        self.pairs = {}
        self.daily = "no_run"
        self.points = {}
        self.deliveries = {}
        self.pair_deliveries = {}
        self.collector_dates = set()
        self.collector_points = set()
        for r in bounded(db.execute("""SELECT source,job,at,target,day,vintage FROM receipts
                WHERE at<=? AND day<=? AND status='complete' ORDER BY at,seq""", (cut, today)), 50000):
            if r["target"] == "import" and r["source"] in ("DAILY", "sessions.v1"):
                self.imports.setdefault(r["source"], []).append(r["at"])
            else:
                self.jobs.setdefault(r["job"], r["at"])
        if "receipt_delivery_v1" in tables:
            for r in bounded(db.execute("""SELECT r.day,r.vintage,r.at,d.kind,d.entity,d.received_at
                    FROM receipts r JOIN receipt_delivery_v1 d USING(seq)
                    WHERE r.source='delivery.v1' AND r.status='complete' AND r.day<=?
                    AND r.at<=? AND d.received_at<=r.at AND (d.announced_at IS NULL
                    OR d.announced_at<=d.received_at)""", (today, cut)), 20000):
                key = (r["day"], r["kind"], r["entity"], r["vintage"])
                self.deliveries[key] = (r["received_at"], r["at"])
                if r["kind"] == "daily_pair":
                    self.pair_deliveries[r["received_at"]] = r["at"]
        if "daily_attempt_v1" in tables:
            self.read_daily(db, today, cut)

    def read_daily(self, db, today, cut):
        # WS0012 uses 'initial' on every attempt. Recover the exact pair key
        # from completed inputs, never by joining just the report date.
        inputs, received = {}, {}
        rows = db.execute("""SELECT r.day,r.target,r.status,r.reason,r.at,d.received_at,
                CASE WHEN r.status='complete' THEN d.payload END AS body
                FROM receipts r JOIN daily_attempt_v1 d USING(seq)
                WHERE r.source='daily.v1' AND r.day<=? AND r.at<=?
                AND (d.received_at IS NULL OR d.received_at<=r.at) ORDER BY r.day,r.seq""", (today, cut))
        previous = None
        for r in bounded(rows, 30000):
            d, target, state = r["day"], r["target"], r["status"]
            if d != previous:
                inputs, received, previous = {}, {}, d
            if target == "pair" and state == "running":
                self.collector_dates.add(d)
            if target == "pair" and d == today:
                self.daily = state if state in ("complete", "incomplete", "blocked", "running",
                    "not_due", "unknown", "missing", "error") else "unknown"
            if state != "complete":
                continue
            if target == "pair":
                if inputs.keys() == FRED | {"GLOBAL", "KR.010060"}:
                    self.pairs[digest([d, r["reason"], inputs, received])] = r["at"]
                    for name in FRED:
                        self.points[digest([d, inputs[name]])] = r["at"]
                elif d == today:
                    self.daily = "unverified"
            elif r["received_at"] and target in FRED | {"GLOBAL", "KR.010060"}:
                self.charge(r["body"])
                inputs[target] = decode(r["body"])
                if target in FRED:
                    self.collector_points.add(digest([d, inputs[target]]))
                received[target] = r["received_at"]

    def charge(self, body):
        if not isinstance(body, str):
            raise sqlite3.OperationalError("invalid stored body")
        self.remaining -= len(body.encode())
        if self.remaining < 0:
            raise sqlite3.OperationalError("snapshot byte limit")

    def match(self, row, body):
        src, d, v = row["source"], row["day"], row["vintage"]
        if src in ("DAILY", "sessions.v1"):
            if v in self.pairs:
                return self.pairs[v]
            if v in self.points:
                return self.points[v]
            if src == "DAILY":
                if row["available"] in self.pair_deliveries:
                    return self.pair_deliveries[row["available"]]
                require(v not in self.collector_points)
                if row["kind"] != "series" and body.get("phase") in ("preopen", "late"):
                    require(d not in self.collector_dates)
            # Legacy imports only have a batch receipt. A serial writer closes
            # the import after its last insert. Never credit an older batch.
            stamps = self.imports.get(src, ())
            pos = bisect_left(stamps, row["inserted"])
            require(pos < len(stamps))
            return stamps[pos]
        if src in ("fred", "ohlcv", "perplexity", "dart"):
            entity = row["entity"]
            if src == "fred":
                entity = body.get("series", entity)
            delivery = self.deliveries.get((d, src, entity, v))
            if delivery and delivery[0] == row["captured"]:
                return delivery[1]
            job = dict(source=src, target=entity.removeprefix("FRED."), date=d, vintage=v,
                       slot="daily" if src == "fred" else row["slot"])
            stamp = self.jobs[digest(job)]
            require(stamp >= row["captured"])
            return stamp
        # No receipt semantics are defined for other archive producers.
        require(row["origin"] == "fixture")
        return None


def visible(row, receipts, cut):
    receipts.charge(row["payload"])
    item = dict(row)
    try:
        d, slot = day(row["day"]), row["slot"]
        require(all(instant(row[k]) == row[k] for k in ("captured", "available", "inserted")))
        require(row["captured"] <= row["available"] and d <= local_day(row["available"]))
        body = decode(row["payload"])
        require(isinstance(body, dict))
        if row["kind"] == "series":
            basis = body.get("priceBasis", "unknown")
            require(basis in ("raw", "adjusted", "unknown"))
            item["priceBasis"] = basis
            if "provider" in body:
                token(body["provider"])
            require("close" in body or "value" in body)
            if slot.startswith("1m:") or body.get("last"):
                minute = slot if slot.startswith("1m:") else "1m:" + body["last"]
                end = datetime.fromisoformat(minute_event(d, minute)) + timedelta(minutes=1)
                require(end <= datetime.fromisoformat(cut))
            elif "close" in body:
                require(instant(d + "T23:59:59.999999+09:00") <= cut)
        item["receiptAt"] = receipts.match(row, body)
        direct = row["vintage"] in receipts.pairs or row["vintage"] in receipts.points
        item["payload"] = project(body, cut, d, direct)
        require(item["payload"])
        if row["kind"] == "summary":
            content = item["payload"].get("content")
            require(content and (not isinstance(content, dict) or content.get("items")))
        return item
    except INVALID:
        return None


def latest(db, table, where, args, receipts, cut):
    rows = db.execute(f"""SELECT '{table}' AS kind,* FROM {table}
        WHERE captured<=? AND available<=? AND inserted<=? AND quality IN ('complete','partial')
        AND {where} ORDER BY day DESC,slot DESC,available DESC,captured DESC,inserted DESC,id DESC""",
                      (cut, cut, cut, *args))
    selected = {}
    for row in bounded(rows, 30000 if table == "series" else 3000):
        item = visible(row, receipts, cut)
        if not item:
            continue
        key = (item["day"], item["entity"])
        if table != "summary":
            key += (item["slot"], item["source"])
        if table == "series":
            key += (item["origin"], item["priceBasis"], item["payload"].get("provider"))
        selected.setdefault(key, item)
    return sorted(selected.values(), key=lambda i: (i["day"], i["slot"], i["entity"], i["source"], i["id"]))


def indicators(db, entity, start, today, cut, bars):
    # WS0017 has no price basis column. Attribute only an unambiguous
    # source/origin history as it existed at calculation time.
    history = {}
    basis = {}
    for bar in bars:
        group = (bar["source"], bar["origin"])
        seen = basis.setdefault(group, set())
        seen.add((bar["priceBasis"], bar["payload"].get("provider")))
        history[group, bar["day"]] = (bar, len(seen) == 1)
    rows = db.execute("""SELECT id,entity,d,indicator,value,ready,readiness,plot_date,plot_status,
            displacement_sessions,version,config_hash,source,source_revision,origin,source_quality,
            captured,available,t,calendar_quality FROM daily_indicator_points
            WHERE entity=? AND d BETWEEN ? AND ? AND captured<=available AND available<=t AND t<=?
            AND (plot_date IS NULL OR plot_date<=?)
            ORDER BY d,source,origin,version,config_hash,indicator,t DESC,available DESC,id DESC""",
                      (entity, start, today, cut, today))
    points = {}
    for row in bounded(rows, 30000):
        group = (row["source"], row["origin"])
        if (group, row["d"]) not in history:
            continue
        bar, unambiguous = history[group, row["d"]]
        if row["value"] is not None and not math.isfinite(row["value"]):
            continue
        if max(bar["available"], bar["inserted"], bar["receiptAt"] or "") > row["t"]:
            continue
        key = tuple(row[k] for k in ("d", "source", "origin", "version", "config_hash", "indicator"))
        if key in points:
            continue
        point = dict(row)
        point["ready"] = bool(point["ready"])
        point["priceBasis"] = bar["priceBasis"] if unambiguous else "unknown"
        points[key] = point
    return list(points.values())


def snapshot(db, params, clock):
    requested = params.pop("asOf")
    require(re.fullmatch(r"[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}"
                         r"(?:\.[0-9]{1,6})?(?:Z|[+-](?:0[0-9]|1[0-3]):[0-5][0-9]|[+-]14:00)", requested))
    cut = instant(requested)
    require(cut <= clock)
    today = local_day(cut)
    result = dict(api=1, lane=lane(db), asOf=cut, date=today, pit=False)
    require(day(params.pop("date")) == today)
    entity = token(params.pop("entity"))
    end = date.fromisoformat(today)
    default_start = date.fromordinal(max(1, end.toordinal() - 29))
    start = day(params.pop("from", default_start.isoformat()))
    interval = params.pop("interval", "1d")
    limit = unsigned(params.pop("limit", "30"))
    offsets = {name: unsigned(params.pop(name+"Offset", "0")) for name in ("raw", "chart", "indicator")}
    previous = unsigned(params.pop("previousLimit", "30"))
    require(not params and interval in ("1m", "1d") and 1 <= limit <= 100 and 1 <= previous <= 100)
    span = (end - date.fromisoformat(start)).days
    require(max(offsets.values()) <= 30000 and 0 <= span <= (30 if interval == "1m" else 3660))

    deadline = monotonic() + 2.5
    db.set_progress_handler(lambda: monotonic() > deadline, 10000)
    try:
        return read_snapshot(db, result, entity, interval, start, limit, offsets, previous)
    finally:
        db.set_progress_handler(None, 0)


def read_snapshot(db, result, entity, interval, start, limit, offsets, previous):
    today, cut = result["date"], result["asOf"]
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    receipts = Receipts(db, tables, today, cut)
    result.update(schema=db.execute("PRAGMA user_version").fetchone()[0], zone="Asia/Seoul",
                  entity=entity, interval=interval, **{"from": start}, dailyStatus=receipts.daily,
                  evidence="retrospective_only", components={})

    def page(name, items):
        offset = offsets[name]
        result[name] = items[offset:offset+limit]
        result[name+"Next"] = offset+limit if offset+limit < len(items) else None
        result["components"][name] = "available" if items else "missing_at_cutoff"

    raw = []
    for kind in ("market", "sector", "stock"):
        where, args = ("day=? AND entity=?", [today, entity]) if kind == "stock" else ("day=?", [today])
        raw.extend(latest(db, kind, where, args, receipts, cut))
    page("raw", raw)
    result["rawKinds"] = {k: "available" if any(i["kind"] == k for i in raw) else "missing_at_cutoff"
                          for k in ("market", "sector", "stock")}
    summaries = latest(db, "summary", "day<=? AND entity IN ('GLOBAL',?) AND slot='daily'",
                       [today, entity], receipts, cut)
    result["brief"] = [s for s in summaries if s["day"] == today]
    prior = [s for s in summaries if s["day"] < today]
    result["previous"] = prior[-previous:]
    result["previousTruncated"] = len(prior) > previous
    for name in ("brief", "previous"):
        result["components"][name] = "available" if result[name] else "missing_at_cutoff"

    has_points = "daily_indicator_points" in tables
    daily = latest(db, "series", "entity=? AND day BETWEEN ? AND ? AND slot='1d'",
                   [entity, "0001-01-01" if has_points else start, today], receipts, cut)
    chart = [b for b in daily if b["day"] >= start] if interval == "1d" else latest(
        db, "series", "entity=? AND day BETWEEN ? AND ? AND slot LIKE '1m:%'",
        [entity, start, today], receipts, cut)
    page("chart", chart)
    page("indicator", indicators(db, entity, start, today, cut, daily) if has_points else [])
    if not has_points:
        result["components"]["indicator"] = "not_installed"
    present = list(result["components"].values()).count("available")
    complete = (present == 5 and "missing_at_cutoff" not in result["rawKinds"].values()
                and {i["entity"] for i in result["brief"]} == {"GLOBAL", entity})
    result["status"] = "empty" if not present else "ok" if complete else "partial"
    return result
