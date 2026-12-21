"""Bounded, retrospective projection of a single MI read transaction."""
from bisect import bisect_left
from datetime import date, datetime, timedelta
import hashlib
from importlib.util import find_spec
import math
import re
import sqlite3
from time import monotonic
from urllib.parse import urlsplit

from .imports import FRED
from .store import day, decode, digest, encode, instant, lane, local_day, minute_event, require, token, unsigned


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
INVALID = (IndexError, ValueError, TypeError, KeyError, OverflowError, RecursionError)


BUDGET_SECONDS = 1.8
MOCK = re.compile(r"^(mock|fixture|synthetic|simulation|demo|generated)(?:$|[. _:-])", re.I)
PROBLEMS = ("error", "missing", "stale")


class Rejected(Exception):
    """Only fixed, public error codes may cross the HTTP boundary."""


def check_time(deadline):
    if monotonic() >= deadline:
        raise Rejected("request_timeout")


def inspect_payload(value, problems, archive):
    # Inspect even fields that will never be public.
    if isinstance(value, list):
        for v in value:
            inspect_payload(v, problems, archive)
    if not isinstance(value, dict):
        return
    for key, item in value.items():
        name = key.lower().replace("_", "").replace("-", "")
        if archive and (item or isinstance(item, (dict, list))):
            if name in ("fixture", "mock", "stagemock", "mocklabel", "generated", "synthetic", "simulation"):
                problems.add("mock_provenance")
            if (name in ("origin", "provider", "source", "sourceclass", "lane", "mode", "phase")
                    and isinstance(item, str) and MOCK.match(item.strip())):
                problems.add("mock_provenance")
        if name in ("status", "quality") and isinstance(item, str):
            problems.add(item.strip().lower())
        if name in ("stale", "failed", "missing") and item:
            problems.add(name)
        inspect_payload(item, problems, archive)


def check_times(value, cutoff, report, direct):
    # A private field can precede a future timestamp in the same object.
    if isinstance(value, list):
        for item in value:
            check_times(item, cutoff, report, direct)
    if not isinstance(value, dict):
        return
    for first, last in (("windowStart", "windowEnd"), ("window_start", "window_end"),
                        ("windowStartAt", "windowEndAt"), ("startAt", "endAt")):
        if first in value:
            require(instant(value[first]) <= instant(value[last]))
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
        if isinstance(item, (dict, list)):
            check_times(item, cutoff, report, direct)


def editorial_summary(body):
    """Omit query-bearing citation links in late DAILY summaries after digest verification."""
    content = body.get("content")
    items = content if isinstance(content, list) else [content]
    if isinstance(content, dict) and isinstance(content.get("items"), list):
        items.extend(content["items"])
    for item in items:
        if not isinstance(item, dict) or not isinstance(item.get("sources"), list):
            continue
        for source in item["sources"]:
            if not isinstance(source, dict) or not isinstance(source.get("url"), str):
                continue
            url = source["url"]
            link = urlsplit(url)
            if (link.query and link.scheme == "https" and link.hostname and link.username is None
                    and link.password is None and not link.fragment and not SENSITIVE.search(url)
                    and not re.search(r"[\s\\]", url) and isinstance(source.get("title"), str)
                    and source["title"].strip()):
                # A truncated URL might identify another document. Keep only its title/date.
                del source["url"]
    return body


def project(value, depth=0):
    require(depth < 20)
    if isinstance(value, list):
        return [project(v, depth+1) for v in value]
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
    out = {}
    for key, item in value.items():
        if key in FIELDS or isinstance(item, (dict, list)):
            if key == "url":
                require(isinstance(item, str) and "://" in item)
            cleaned = project(item, depth+1)
            if key in FIELDS:
                out[key] = cleaned
    return out


def bounded(rows, maximum, deadline):
    for index, row in enumerate(rows):
        check_time(deadline)
        if index >= maximum:
            raise sqlite3.OperationalError("snapshot scan limit")
        yield row


class Receipts:
    """Index only visible completions. Future receipts cannot affect eligibility."""

    def __init__(self, db, tables, today, cut, deadline):
        self.deadline = deadline
        self.engine = None
        self.canonical = {}
        if "indicator_materializations" in tables and find_spec(__package__ + ".indicators"):
            from . import indicators as engine
            if hasattr(engine, "_valid_cached_points"):
                self.engine = engine
        self.archive = lane(db) == "archive"
        self.issues = []
        self.remaining = 16 * 1024 * 1024
        self.jobs = {}
        self.claimed = set()
        self.failures = {}
        self.last_failed = {}
        self.imports = {}
        self.pairs = {}
        self.daily = "no_run"
        self.points = {}
        self.deliveries = {}
        self.pair_deliveries = {}
        self.collector_dates = set()
        self.collector_points = set()
        for r in bounded(db.execute("""SELECT source,job,at,target,day,vintage,status FROM receipts
                WHERE at<=? AND day<=? AND (status IN ('complete','error','missing')
                OR (source='ohlcv' AND status='claimed')) ORDER BY at,seq""", (cut, today)), 50000, deadline):
            if r["status"] == "claimed":
                self.claimed.add(r["job"])
            elif r["status"] != "complete":
                self.failures[r["job"]] = r["at"]
                self.last_failed[r["day"], r["source"], r["target"]] = r
            elif r["target"] == "import" and r["source"] in ("DAILY", "sessions.v1"):
                self.imports.setdefault(r["source"], []).append(r["at"])
            else:
                self.jobs.setdefault(r["job"], r["at"])
        if "receipt_delivery_v1" in tables:
            for r in bounded(db.execute("""SELECT r.day,r.vintage,r.at,r.status,r.job,r.target,
                    d.kind,d.entity,d.received_at,d.announced_at,d.due_state,d.due_at
                    FROM receipts r JOIN receipt_delivery_v1 d USING(seq)
                    WHERE r.source='delivery.v1' AND r.status IN ('complete','error','missing') AND r.day<=?
                    AND r.at<=? AND (d.received_at IS NULL OR d.received_at<=r.at)
                    AND (d.announced_at IS NULL OR d.announced_at<=r.at) ORDER BY r.at,r.seq""", (today, cut)), 20000, deadline):
                if r["kind"] == "daily_pair":
                    self.read_pair_delivery(r)
                    continue
                if r["status"] != "complete":
                    if r["kind"] in ("fred", "ohlcv"):
                        self.last_failed[r["day"], r["kind"], r["entity"]] = r
                    continue
                if not r["received_at"] or (r["announced_at"] and r["announced_at"] > r["received_at"]):
                    continue
                key = (r["day"], r["kind"], r["entity"], r["vintage"])
                self.deliveries[key] = (r["received_at"], r["at"])
        if "daily_attempt_v1" in tables:
            self.read_daily(db, today, cut)

    def read_pair_delivery(self, row):
        # #88 stores one receipt for GLOBAL and KR.010060. Scope both
        # successes and failures to the writer's logical report targets.
        try:
            d, entity = day(row["day"]), token(row["entity"])
            job = digest(["delivery.v1", "daily_pair", entity, d, token(row["vintage"])])
            require(row["job"] == job and row["target"] == "import" and entity == "KR.010060")
            for k in ("at", "received_at", "announced_at", "due_at"):
                if row[k] is not None:
                    require(instant(row[k]) == row[k])
            received = row["received_at"]
            require((received is None) == (row["status"] == "missing"))
            checked = received or row["at"]
            require(not row["announced_at"] or row["announced_at"] <= checked)
            due = row["announced_at"] or (row["due_at"] and row["due_at"] <= checked)
            expected = "due" if due else "not_due" if row["due_at"] else "unknown"
            require(row["due_state"] == expected and (due or row["status"] == "error"))
        except INVALID:
            raise Rejected("record_mismatch") from None
        if row["status"] == "complete":
            self.pair_deliveries[received] = (d, entity, row["at"])
        else:
            for target in ("GLOBAL", entity):
                self.last_failed[d, "DAILY", target] = row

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
        for r in bounded(rows, 30000, self.deadline):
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
                    phase = r["reason"]
                    version = digest([d, phase, inputs, received])
                    # Match normalized content to the receipt as well as checking
                    # the local row ID. No raw provider response is available here.
                    stock = inputs["KR.010060"]
                    self.pairs[version] = r["at"], {
                        ("market", "GLOBAL"): digest(dict(phase=phase, provider="FRED",
                            indicators=[inputs[k] for k in sorted(FRED)])),
                        ("stock", "KR.010060"): digest(dict(phase=phase, provider="Perplexity", sections=stock)),
                        ("summary", "GLOBAL"): digest(dict(phase=phase, content=dict(
                            items=inputs["GLOBAL"], provider="Perplexity"))),
                        ("summary", "KR.010060"): digest(dict(phase=phase, content=stock))}
                    for name in FRED:
                        self.points[digest([d, inputs[name]])] = r["at"], digest(inputs[name])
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

    def newer_failure(self, item):
        # Provider transport failures may have only a receipt and no data row.
        d, src, entity = item["day"], item["source"], item["entity"]
        if src == "DAILY" and item["slot"] == "daily" and item["kind"] in ("market", "stock", "summary"):
            failure = self.last_failed.get((d, src, entity))
            # Without a per-row receipt FK, a tie cannot prove recovery.
            if failure and failure["at"] >= item["receiptAt"]:
                return failure
            return None
        if src not in ("fred", "ohlcv", "perplexity", "dart"):
            return None
        if src == "fred" and item["kind"] == "market":
            entity = "FRED." + item["slot"]
        slot = "daily" if src == "fred" else item["slot"]
        target = entity.removeprefix("FRED.") + "/" + slot
        keys = [target, entity] if slot in ("daily", "1d") else [target]
        return max((r for k in keys if (r := self.last_failed.get((d, src, k)))
                    and r["at"] > item["receiptAt"]), key=lambda r: r["at"], default=None)

    def match(self, row, body):
        src, d, v = row["source"], row["day"], row["vintage"]
        if src in ("DAILY", "sessions.v1"):
            if v in self.pairs:
                at, expected = self.pairs[v]
                if expected.get((row["kind"], row["entity"])) != digest(body):
                    raise Rejected("record_mismatch")
                return at
            if v in self.points:
                at, expected = self.points[v]
                if digest(body) != expected:
                    raise Rejected("record_mismatch")
                return at
            if src == "DAILY":
                pair = self.pair_deliveries.get(row["available"])
                if pair:
                    report, entity, at = pair
                    if row["kind"] == "series" and d <= report and row["entity"].startswith("FRED."):
                        return at
                    if d == report and row["entity"] in ("GLOBAL", entity) and row["slot"] == "daily":
                        return at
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
            index = self.failures if row["quality"] in ("error", "missing") else self.jobs
            stamp = index[digest(job)]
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
        try:
            body = decode(row["payload"])
        except INVALID:
            raise Rejected("record_mismatch") from None
        if not isinstance(body, dict):
            raise Rejected("record_mismatch")
        canonical = (receipts.engine and row["kind"] == "series" and slot == "1d"
                     and row["source"] == "ohlcv" and body.get("provider") == "KIS"
                     and "price_basis" in body)
        if canonical:
            # #93's direct KIS writer records receipt in captured/available.
            # #88 job receipts still apply to its separate priceBasis format.
            require((row["origin"] == "fixture") != receipts.archive)
            basis = body["price_basis"]
            require(basis in receipts.engine.SUPPORTED.get(row["entity"], ()))
            finality = body.get("daily_finality")
            if isinstance(finality, dict) and finality.get("status") in ("provisional", "uncertified"):
                return None
            if d == local_day(cut):
                require(receipts.engine._same_day_finality(
                    row, body, receipts.engine._session(body), "KIS", row["entity"]))
            job = digest(dict(source="ohlcv", target=row["entity"], date=d, vintage=row["vintage"], slot=slot))
            if job in receipts.claimed or job in receipts.jobs or job in receipts.failures:
                item["receiptAt"] = receipts.match(row, body)
                item["receiptKind"] = "job"
            else:
                item["receiptAt"] = row["captured"]
                item["receiptKind"] = "kis_series_timestamp"
        else:
            item["receiptAt"] = receipts.match(row, body)
        problems = {row["quality"]}
        inspect_payload({"source": row["source"], "origin": row["origin"], "body": body},
                        problems, receipts.archive)
        if canonical:
            item["_series"] = (row["origin"], body["price_basis"], "KIS")
            expiry = (body[k] for k in ("expiresAt", "expires_at") if k in body)
            if body.get("expired") or "expired" in problems or any(instant(t) <= cut for t in expiry):
                problems.add("stale")
        if "failed" in problems:
            problems.add("error")
        problem = next((p for p in PROBLEMS if p in problems), None)
        failure = receipts.newer_failure(item)
        if (not canonical and row["kind"] == "series"
                and (slot.startswith("1m:") or "close" in body or body.get("last"))):
            require(closed_at(d, slot, body) <= cut)
        direct = row["vintage"] in receipts.pairs or row["vintage"] in receipts.points
        # Keep the original nested window checks for indicator inputs too.
        # A bar whose metadata postdates its own declared availability cannot
        # establish a safe input time for a historical calculation.
        if not canonical and row["kind"] == "series" and slot == "1d" and "close" in body:
            cut = min(cut, max(row["available"], closed_at(d, slot, body)))
        check_times(body, row["available"] if canonical else cut, d, direct)
        key = [row[k] for k in ("entity", "day", "slot", "source", "vintage", "origin")]
        if "mock_provenance" in problems:
            raise Rejected("untrusted_provenance")
        if digest([row["kind"], key, row["quality"], body]) != row["id"]:
            raise Rejected("record_mismatch")
        if failure:
            item.update(problem=failure["status"], vintage=failure["vintage"], available=failure["at"])
            return item
        if problem:
            item["problem"] = problem
            return item
    except INVALID:
        return None

    # This revision is eligible. Public-field rejection must occupy the
    # same slot as a reported failure, never restart selection on older rows.
    try:
        if row["kind"] == "series":
            if canonical:
                from .asof_v1 import evaluate
                receipts.canonical[row["id"]] = evaluate(receipts.engine, row, body, cut)
            basis = body["price_basis"] if canonical else body.get("priceBasis", "unknown")
            require(canonical or basis in ("raw", "adjusted", "unknown"))
            item["priceBasis"] = basis
            if "provider" in body:
                token(body["provider"])
            item["_series"] = (row["origin"], basis, body.get("provider"))
            require("close" in body or "value" in body)
        if row["kind"] == "summary" and row["source"] == "DAILY" and row["origin"] == "late":
            editorial_summary(body)
        item["payload"] = project(body)
        require(item["payload"])
        if row["kind"] == "summary":
            content = item["payload"].get("content")
            require(content and (not isinstance(content, dict) or content.get("items")))
    except INVALID:
        item.pop("payload", None)
        item["problem"] = "projection_rejected"
    return item


def latest(db, table, where, args, receipts, cut):
    rows = db.execute(f"""SELECT '{table}' AS kind,* FROM {table}
        WHERE captured<=? AND available<=? AND inserted<=?
        AND {where} ORDER BY day DESC,slot DESC,available DESC,captured DESC,inserted DESC,id DESC""",
                      (cut, cut, cut, *args))
    selected = {}
    blocked, seen = set(), set()
    for row in bounded(rows, 30000 if table == "series" else 3000, receipts.deadline):
        item = visible(row, receipts, cut)
        if not item:
            continue
        key = (item["day"], item["entity"])
        if table != "summary":
            key += (item["slot"], item["source"])
        slot = key
        key += item.pop("_series", ())
        if slot in blocked or key in blocked:
            continue
        if "problem" in item:
            # A failure can lack provider/basis. Never let that revive older prices.
            if key not in seen:
                if len(receipts.issues) >= 100:
                    raise Rejected("revision_limit")
                receipts.issues.append({k: item[k] for k in (
                    "kind", "entity", "day", "slot", "source", "vintage", "available", "problem")})
            blocked.add(key)
            continue
        seen.add(slot)
        seen.add(key)
        selected.setdefault(key, item)
    return sorted(selected.values(), key=lambda i: (i["day"], i["slot"], i["entity"], i["source"], i["id"]))


def closed_at(d, slot, body):
    if slot.startswith("1m:") or body.get("last"):
        minute = slot if slot.startswith("1m:") else "1m:" + body["last"]
        end = datetime.fromisoformat(minute_event(d, minute)) + timedelta(minutes=1)
        return end.isoformat(timespec="microseconds")
    return instant(d + "T23:59:59.999999+09:00")


def input_index(bars):
    """Index verified daily records only. Never calculate indicator values."""
    groups = {}
    for b in bars:
        groups.setdefault((b["source"], b["origin"]), []).append(b)
    index = {}
    for group, rows in groups.items():
        prefix = hashlib.sha256(b"mi-daily-bars-v1\0")
        basis, dates, known, prefixes = set(), [], [], []
        positions = {}
        for b in rows:
            d, body = b["day"], b["payload"]
            basis.add((b["priceBasis"], body.get("provider")))
            if (len(basis) != 1 or b["priceBasis"] == "unknown" or d in positions
                    or any(type(body.get(k)) not in (int, float) for k in ("open", "high", "low", "close", "volume"))):
                # Mixed providers or ambiguous revisions cannot prove a rolling series.
                break
            positions[d] = len(dates)
            dates.append(d)
            known.append(max(known[-1] if known else "", b["inserted"], b["available"],
                             b["receiptAt"] or "", closed_at(d, b["slot"], body)))
            prefix.update(encode([d, b["id"], b["quality"]]).encode() + b"\n")
            prefixes.append(prefix.hexdigest())
        else:
            index[group] = (rows, positions, dates, known, prefixes)
    return index


def checked_point(row, history):
    # Only WS0017's implicit bar calendar can be reconstructed from this DB.
    require(row["version"] == "mi-daily-indicators-v1" and row["calendar_source"] == "source_bar_dates"
            and row["calendar_quality"] == "unverified")
    config = decode(row["config"])
    require(digest(config) == row["config_hash"])
    group = row["source"], row["origin"]
    bars, positions, dates, known, prefixes = history[group]
    i = positions[row["d"]]
    name = row["indicator"]
    periods = {"volume": 1, "ichimoku_conversion": 9, "ichimoku_base": 26, "ichimoku_span_a": 26,
               "ichimoku_span_b": 52, "ichimoku_cloud_top": 52, "ichimoku_cloud_bottom": 52}
    if name in ("macd_line", "macd_signal", "macd_histogram", "rsi_14", "rsi_signal_9"):
        used = bars[:i+1]
        dependencies = [prefixes[i]]
    else:
        if name in ("ma1", "ma2", "ma3", "ma4"):
            period = config["ma_periods"][int(name[-1])-1]
            require(type(period) is int and 1 <= period <= 1000)
        else:
            period = periods[name]
        used = bars[max(0, i+1-period):i+1]
        dependencies = [v["id"] for v in used]
    shift = 26 if name.startswith(("ichimoku_span_", "ichimoku_cloud_")) else 0
    end = min(i + shift, len(dates)-1)
    require(row["displacement_sessions"] == shift and known[end] <= row["t"]
            and instant(row["t"]) == row["t"] and row["available"] <= row["t"]
            and max(b["captured"] for b in used) == row["captured"]
            and max(b["available"] for b in used) == row["available"])
    revision = digest([*group, row["version"], row["config_hash"], dependencies,
                       row["calendar_source"], row["calendar_quality"], dates[:end+1]])
    require(revision == row["source_revision"])
    ready = bool(row["ready"])
    require(row["ready"] in (0, 1) and ready == (row["value"] is not None)
            and (not ready or math.isfinite(row["value"]))
            and row["readiness"] == ("ready_partial_source" if ready else "warming_up"))
    fields = ("entity", "d", "indicator", "version", "config_hash", "source", "origin",
              "source_revision", "value")
    tail = ("readiness", "plot_date", "plot_status", "source_quality", "captured", "available",
            "calendar_source", "calendar_quality")
    require(row["id"] == digest([*(row[k] for k in fields), ready, *(row[k] for k in tail)]))
    point = dict(row)
    del point["config"]
    point.update(ready=ready, priceBasis=bars[i]["priceBasis"])
    return point


def indicators(db, entity, start, today, cut, bars, receipts):
    history = input_index(bars)
    columns = {r["name"] for r in db.execute("PRAGMA table_info(daily_indicator_points)")}
    metadata = ("config,calendar_source" if {"config", "calendar_source"} <= columns
                else "NULL AS config,NULL AS calendar_source")
    rows = db.execute(f"""SELECT id,entity,d,indicator,value,ready,readiness,plot_date,plot_status,
            displacement_sessions,version,config_hash,source,source_revision,origin,source_quality,
            captured,available,t,calendar_quality,{metadata} FROM daily_indicator_points
            WHERE entity=? AND d BETWEEN ? AND ? AND captured<=? AND available<=? AND t<=?
            AND (plot_date IS NULL OR plot_date<=?)
            ORDER BY d,source,origin,version,config_hash,indicator,t DESC,available DESC,id DESC""",
                      (entity, start, today, cut, cut, cut, today))
    seen, points = set(), []
    for row in bounded(rows, 30000, receipts.deadline):
        key = tuple(row[k] for k in ("d", "source", "origin", "version", "config_hash", "indicator"))
        if key in seen:
            continue
        seen.add(key)
        try:
            if row["config"] is not None:
                receipts.charge(row["config"])
            points.append(checked_point(row, history))
        except INVALID:
            continue
    return points, len(seen) - len(points)


def snapshot(db, params, clock, *, deadline=None):
    if deadline is None:
        deadline = monotonic() + BUDGET_SECONDS
    check_time(deadline)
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

    db.set_progress_handler(lambda: monotonic() > deadline, 10000)
    try:
        value = read_snapshot(db, result, entity, interval, start, limit, offsets, previous, deadline)
        check_time(deadline)
        return value
    finally:
        db.set_progress_handler(None, 0)


def read_snapshot(db, result, entity, interval, start, limit, offsets, previous, deadline):
    today, cut = result["date"], result["asOf"]
    tables = {r[0] for r in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    receipts = Receipts(db, tables, today, cut, deadline)
    result.update(revisionIssues=receipts.issues, integrity="local_digest_only", decisionEligible=False)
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
    for issue in receipts.issues:
        result["rawKinds"][issue["kind"]] = issue["problem"]
    summaries = latest(db, "summary", "day<=? AND entity IN ('GLOBAL',?) AND slot='daily'",
                       [today, entity], receipts, cut)
    result["brief"] = [s for s in summaries if s["day"] == today]
    prior = [s for s in summaries if s["day"] < today]
    result["previous"] = prior[-previous:]
    result["previousTruncated"] = len(prior) > previous
    for name in ("brief", "previous"):
        result["components"][name] = "available" if result[name] else "missing_at_cutoff"

    result["briefKinds"] = {key: next((s["quality"] for s in result["brief"] if s["entity"] == key),
                                      "missing_at_cutoff") for key in ("GLOBAL", entity)}
    if result["brief"] and any(q != "complete" for q in result["briefKinds"].values()):
        result["components"]["brief"] = "partial"
    v1 = "indicator_materializations" in tables
    has_points = v1 or "daily_indicator_points" in tables
    daily = latest(db, "series", "entity=? AND day BETWEEN ? AND ? AND slot='1d'",
                   [entity, "0001-01-01" if has_points else start, today], receipts, cut)
    chart = [b for b in daily if b["day"] >= start] if interval == "1d" else latest(
        db, "series", "entity=? AND day BETWEEN ? AND ? AND slot LIKE '1m:%'",
        [entity, start, today], receipts, cut)
    page("chart", chart)
    points, withheld = [], 0
    if receipts.engine:
        from .asof_v1 import stored
        points, withheld = stored(db, receipts.engine, entity, daily, start, cut, receipts)
    elif has_points and not v1:
        points, withheld = indicators(db, entity, start, today, cut, daily, receipts)
    page("indicator", points)
    result["indicatorsWithheld"] = withheld
    if withheld:
        result["components"]["indicator"] = "partial" if points else "unverified"
    if v1 and not receipts.engine:
        result["components"]["indicator"] = "evaluator_unavailable"
    elif v1 and any(p["readiness"] != "ready" for p in points):
        result["components"]["indicator"] = "partial"
    if not has_points:
        result["components"]["indicator"] = "not_installed"
    present = any(state in ("available", "partial") for state in result["components"].values())
    complete = (not receipts.issues and all(state == "available" for state in result["components"].values())
                and "missing_at_cutoff" not in result["rawKinds"].values()
                and all(q == "complete" for q in result["briefKinds"].values())
                and all(i["quality"] == "complete" for i in raw + chart + result["previous"]))
    result["status"] = "empty" if not present else "ok" if complete else "partial"
    return result
