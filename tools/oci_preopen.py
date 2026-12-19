"""Offline A1-v2 paper experiment. No trading, database or provider imports."""
import asyncio
from dataclasses import asdict, dataclass
from datetime import datetime, timezone
from http.client import HTTPException
import hashlib
import json
import math
import os
import re

# KIND 11637 and 20261105000216. Include 20 preceding sessions for warmup.
CALENDAR = tuple(f"2026-{d[:2]}-{d[2:]}" for d in """
1001 1002 1006 1007 1008 1012 1013 1014 1015 1016 1019 1020 1021 1022 1023 1026 1027 1028 1029 1030
1102 1103 1104 1105 1106 1109 1110 1111 1112 1113 1116 1117 1118 1119 1120 1123 1124 1125 1126 1127 1130
1201 1202 1203 1204 1207 1208 1209 1210 1211 1214 1215 1216 1217
""".split())
DATES = CALENDAR[20:]
OCI = "KR.010060"
CONFIG = "cd4fe8715ae8df540329f7475b6e8a60bbc4d1952cf8a60a8bd4f96f086b8540"
VERSION = "mi-daily-indicators-read-v1"


def digest(value):
    raw = json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False, allow_nan=False)
    return hashlib.sha256(raw.encode()).hexdigest()


def require(ok):
    if not ok:
        raise ValueError("invalid paper input")


def utc(text):
    require(isinstance(text, str) and re.fullmatch(
        r"\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?(?:Z|[+-]\d\d:\d\d)", text))
    return datetime.fromisoformat(text.replace("Z", "+00:00")).astimezone(timezone.utc)


def session(day, event):
    if day == "2026-11-19":
        event = {"09:00": "10:00", "15:30": "16:30"}.get(event, event)
    return utc(f"{day}T{event}:00+09:00")


def tick(price):
    # Same unified KR equity grid as tools/fill_chaser.py, without broker imports.
    return next((unit for ceiling, unit in ((2000, 1), (5000, 5), (20000, 10),
                 (50000, 50), (200000, 100), (500000, 500)) if price < ceiling), 1000)


@dataclass(frozen=True)
class Pricing:
    offset_bp: int = 0
    max_distance_bp: int = 100
    band_bp: int = 300

    def __post_init__(self):
        require(all(type(x) is int for x in asdict(self).values()))
        require(abs(self.offset_bp) <= self.max_distance_bp <= 500 and 1 <= self.band_bp <= 500)

    def price(self, close):
        if type(close) is not int or close <= 0 or close % tick(close):
            return None
        target = close * (10000 + self.offset_bp) // 10000
        limit = target - target % tick(target)
        if limit > 0 and abs(limit-close)*10000 <= min(self.max_distance_bp, self.band_bp)*close:
            return limit
        return None


def read(get, route, lane, entity, day, cut, **params):
    view = get(route, entity=entity, asOf=cut.isoformat(timespec="microseconds"), **params)
    require(view["api"] == view["schema"] == 1 and view["lane"] == lane and view["pit"] is False
            and view["date"] == day and view["entity"] == entity and utc(view["asOf"]) == cut)
    if route == "asof":
        require(view["zone"] == "Asia/Seoul" and view["from"] == params["from"]
                and view["interval"] == "1d" and view["decisionEligible"] is False
                and view["evidence"] == "retrospective_only" and view["status"] in ("ok", "partial", "empty"))
        require(all(isinstance(view[k], list) for k in ("raw", "brief", "previous", "chart", "indicator",
                                                         "revisionIssues"))
                and all(k in view for k in ("chartNext", "rawNext", "previousTruncated", "rawKinds", "briefKinds")))
    return view


def metadata(row, lane, cut):
    require(row["origin"] in (("fixture",) if lane == "fixture" else ("observed", "late"))
            and row["quality"] == "complete" and re.fullmatch("[0-9a-f]{64}", row["id"]))
    require(utc(row["captured"]) <= utc(row["available"]) <= cut
            and utc(row["inserted"]) <= cut and ((lane == "fixture" and row["receiptAt"] is None)
            or utc(row["captured"]) <= utc(row["receiptAt"]) <= cut))
    return {k: row[k] for k in ("id", "kind", "entity", "day", "origin", "quality", "source",
                                "captured", "available", "inserted", "receiptAt")}


def report(row, lane, cut, day, days):
    item = metadata(row, lane, cut)
    kind = item["kind"]
    require(kind in ("market", "sector", "stock", "summary") and
            (item["day"] == day or (kind == "summary" and item["day"] in days)))
    if kind in ("stock", "summary"):
        require(item["entity"] == OCI or (kind == "summary" and item["entity"] == "GLOBAL"))
    body = row["payload"]
    # MI validated nested timestamps before projection. Only admit meaningful text or numbers.
    def meaningful(obj):
        if isinstance(obj, list):
            return any(map(meaningful, obj))
        if not isinstance(obj, dict):
            return False
        return any((k in ("text", "title", "summary", "content", "snippet") and isinstance(v, str)
                    and bool(v.strip())) or (k == "value" and type(v) in (int, float) and math.isfinite(v))
                   or meaningful(v) for k, v in obj.items())
    require(meaningful(body))
    return dict(item, payload=body)


def bar(row, lane, cut, days, entity=OCI):
    basis = "unadjusted" if entity == OCI else "index_reported"
    item = metadata(row, lane, cut)
    payload = row["payload"]
    require(item["day"] in days and row["slot"] == "1d" and item["kind"] == "series"
            and item["entity"] == entity and item["source"] == "ohlcv" and payload["provider"] == "KIS"
            and row["priceBasis"] == basis and session(item["day"], "15:30") <= utc(item["captured"]))
    values = {k: payload[k] for k in ("open", "high", "low", "close", "volume")}
    require(all(type(x) in (float, int) and math.isfinite(x) and (entity != OCI or int(x) == x) for x in values.values())
            and 0 < values["low"] <= min(values["open"], values["close"])
            and max(values["open"], values["close"]) <= values["high"] and values["volume"] >= 0)
    return dict(item, **values, priceBasis=basis, provider="KIS", vintage=row["vintage"])


def averages(view, snapshot, bars, days, cut):
    last = bars[days[-1]]
    require(view["inputReadiness"] == "session_calendar_verified" and view["configHash"] == CONFIG
            and view["version"] == VERSION and view["itemsNext"] is None and len(view["items"]) == 1)
    item = view["items"][0]
    require(item["d"] == days[-1] and item["vintage"] == last["vintage"] and item["bar_quality"] == "complete"
            and all(item["raw"][k] == last[k] for k in ("open", "high", "low", "close", "volume")))
    results = []
    for name, period in (("ma1", 5), ("ma2", 20)):
        p = item["points"][name]
        if not p["ready"] or any(d not in bars for d in days[-period:]):
            continue
        used = [bars[d] for d in days[-period:]]
        stored = [q for q in snapshot["indicator"] if q["barId"] == last["id"] and q["indicator"] == name]
        if len(stored) != 1:
            continue
        q = stored[0]
        require(all(q[k] == p[k] for k in p) and q["config_hash"] == CONFIG and q["version"] == VERSION
                and q["entity"] == OCI and q["provider"] == "KIS" and q["source"] == "ohlcv"
                and q["d"] == last["day"] and utc(q["captured_at"]) == max(utc(b["captured"]) for b in used)
                and utc(q["available_at"]) == max(utc(b["available"]) for b in used)
                and q["origin"] == last["origin"] and q["priceBasis"] == "unadjusted"
                and q["source_quality"] == "complete" and q["readiness"] == "ready"
                and q["plot_date"] == q["plot_source_date"] == last["day"]
                and q["displacement_sessions"] == 0 and utc(q["available_at"]) <= utc(q["materializedAt"]) <= cut
                and all(b["origin"] == last["origin"] for b in used)
                and q["value"] == sum(b["close"] for b in used)/period)
        results.append(dict(kind="indicator", id=q["source_revision"], entity=OCI, day=last["day"],
                            period=period, value=q["value"], available=q["materializedAt"],
                            inputs=[b["id"] for b in used]))
    return results


INVALID = (ValueError, KeyError, TypeError, AttributeError, IndexError, OSError, OverflowError, HTTPException)


def context(get, lane, day):
    require(lane in ("fixture", "archive") and day in DATES)
    index = CALENDAR.index(day)
    days = CALENDAR[index-20:index]
    cut = session(day, "08:40")
    request = dict(date=day, asOf=cut.isoformat(timespec="microseconds"), ticker="010060",
                   model="gpt-6-luna", effort="max", version="A1-v2", mode="ON", lane=lane,
                   evidence=[], pit=False, decisionEligible=False)
    evidence = request["evidence"]
    try:
        snapshot = read(get, "asof", lane, OCI, day, cut, date=day, limit=100, **{"from": days[0]})
    except INVALID:
        return request, "MI_ASOF_UNAVAILABLE", None
    bars = {}
    for r in snapshot["chart"] if snapshot["chartNext"] is None else []:
        try:
            b = bar(r, lane, cut, days)
            bars[b["day"]] = b if b["day"] not in bars else None
        except INVALID:
            continue
    bars = {d: b for d, b in bars.items() if b}
    evidence.extend(bars[d] for d in sorted(bars))
    for r in snapshot["raw"] + snapshot["brief"] + snapshot["previous"]:
        try:
            evidence.append(report(r, lane, cut, day, days))
        except INVALID:
            continue
    # Indices are independent context, never a substitute for the instrument.
    request["indices"] = {}
    for entity in ("INDEX.KOSPI", "INDEX.KOSDAQ"):
        try:
            market = read(get, "asof", lane, entity, day, cut, date=day, limit=100, **{"from": days[-1]})
            candidates = [r for r in market["chart"] if r["day"] == days[-1]
                          and r["priceBasis"] == "index_reported"]
            require(len(candidates) == 1)
            evidence.append(bar(candidates[0], lane, cut, days, entity))
            request["indices"][entity] = "available"
        except INVALID:
            request["indices"][entity] = "missing_or_unverified"
    last = bars.get(days[-1])
    scope = dict(source="ohlcv", provider="KIS", priceBasis="unadjusted",
                 origin=last["origin"] if last else ("fixture" if lane == "fixture" else "late"))
    try:
        view = read(get, "indicators", lane, OCI, day, cut, **scope, to=days[-1], limit=1, **{"from": days[-1]})
        require(all(view[k] == v for k, v in scope.items()))
        if last:
            recent = read(get, "asof", lane, OCI, day, cut, date=day, limit=100, **{"from": days[-1]})
            evidence.extend(averages(view, recent, bars, days, cut))
        request["indicatorStatus"] = "verified" if any(e["kind"] == "indicator" for e in evidence) else "missing_or_unverified"
    except INVALID:
        request["indicatorStatus"] = "unavailable"
    request["quality"] = dict(indices=request["indices"], status=snapshot["status"],
                              raw=snapshot["rawKinds"], brief=snapshot["briefKinds"],
                              issues=len(snapshot["revisionIssues"]), truncated=bool(snapshot["rawNext"]
                              or snapshot["chartNext"] or snapshot["previousTruncated"]))
    company = any(e["entity"] == OCI and e["kind"] in ("stock", "summary") and e["day"] == day
                  and utc(e["captured"]) >= session(day, "00:00") for e in evidence)
    return request, None if last or company else "NO_TIMELY_OCI", int(last["close"]) if last else None


def save_once(path, obj):
    with os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "w") as f:
        json.dump(obj, f, allow_nan=False)
        f.flush()
        os.fsync(f.fileno())


def freeze(folder, name, obj):
    path = folder / name
    try:
        save_once(path, obj)
    except FileExistsError:
        require(json.loads(path.read_text()) == obj)


def validate(answer, key, request):
    require(set(answer) == {"model", "effort", "request", "action", "evidence_ids"})
    ids = answer["evidence_ids"]
    require(answer["model"] == request["model"] and answer["effort"] == request["effort"]
            and answer["request"] == key and answer["action"] in ("ALLOW", "WAIT", "AVOID")
            and isinstance(ids, list) and 1 <= len(ids) <= 32
            and set(ids) <= {e["id"] for e in request["evidence"]}
            and any(e["entity"] == OCI and e["id"] in ids for e in request["evidence"]))
    return answer["action"]


async def decide(folder, request, transport):
    # Permanent claim even on timeout or crash. Price changes never create model requests.
    key = digest(request)
    name = request["date"]
    require(name in DATES and request.get("lane") in ("fixture", "sealed-paper"))
    path = folder / (name + ".result")
    try:
        save_once(folder / name, key)
    except FileExistsError:
        require(json.loads((folder / name).read_text()) == key)
        if not path.exists():
            return None, "CLAIM_UNRESOLVED"
        saved = json.loads(path.read_text())
        require(saved["digest"] == digest(saved["answer"]))
        return validate(saved["answer"], key, request), None
    try:
        answer = await asyncio.wait_for(transport(json.loads(json.dumps(request)), key), 45)
        action = validate(answer, key, request)
        save_once(path, dict(answer=answer, digest=digest(answer)))
        return action, None
    except Exception:
        return None, "MODEL_UNVERIFIED"


async def replay(get, lane, folder, pricing=Pricing(), *, fixture=None, sealed_host=None, calibration=False):
    """sealed_host must independently supply authenticated originals. Never promote a reader flag."""
    require(type(pricing) is Pricing)
    require(lane in ("archive", "fixture") and (fixture is None or lane == "fixture")
            and (sealed_host is None or lane == "archive"))
    folder.mkdir(mode=0o700, parents=True, exist_ok=True)
    require(not folder.is_symlink() and folder.stat().st_mode & 0o077 == 0)
    freeze(folder, "lane", lane)
    if calibration:
        require(not (folder / "pricing").exists())
    else:
        freeze(folder, "pricing", asdict(pricing))
    rows = []
    for day in DATES[:21] if calibration else DATES:
        req, reason, close = context(get, lane, day)
        row = dict(date=day, split="calibration" if day < "2026-12" else "holdout",
                   open=session(day, "09:00").isoformat(), asOf=req["asOf"], inputHash=digest(req),
                   quality=req.get("quality"), indicators=req.get("indicatorStatus"),
                   evidenceCount=len(req["evidence"]), priorCloseAvailable=close is not None,
                   sources=[dict(kind=e["kind"], day=e["day"], available=e["available"],
                                 entity=e["entity"], source=e.get("source", "KIS"), captured=e.get("captured"),
                                 receipt=e.get("receiptAt"), inserted=e.get("inserted"),
                                 origin=e.get("origin", "derived")) for e in req["evidence"]],
                   mode="fixture" if lane == "fixture" else "retrospective_only",
                   action=None, paperOrder=None, fill=None, netPct=None)
        if not reason and lane == "archive":
            reason = "UNSEALED_ASOF"
            if sealed_host is not None:
                # Trusted host replays its own sealed, content-identical evidence only.
                try:
                    original = sealed_host.verify_original(day)
                    sealed = original["packet"]
                    at = utc(original["sealedAt"])
                    require(sealed["lane"] == "sealed-paper" and sealed["pit"] is True
                            and sealed["decisionEligible"] is True and original["digest"] == digest(sealed)
                            and at <= utc(req["asOf"]) and all(
                                utc(e[k]) <= at for e in req["evidence"]
                                for k in ("available", "receiptAt", "inserted") if k in e))
                    # Compare the independent packet to the diagnostic projection. Never
                    # submit the projection or rewrite its PIT/eligibility flags.
                    projected = dict(sealed, lane="archive", pit=False, decisionEligible=False)
                    require(digest(projected) == row["inputHash"])
                    req = sealed
                    row.update(mode="sealed_replay", inputHash=digest(req))
                    reason = None
                except Exception:
                    reason = "SEAL_UNVERIFIED"
        if not reason:
            transport = fixture if lane == "fixture" else getattr(sealed_host, "decide", None)
            if transport is None:
                reason = "NO_MODEL"
            else:
                try:
                    row["action"], reason = await decide(folder, req, transport)
                except INVALID:
                    reason = "LEDGER_CONFLICT"
        if row["action"] == "ALLOW":
            limit = pricing.price(close)
            if limit is not None:
                row["paperOrder"] = dict(type="PAPER_LIMIT", quantity=1, limitKRW=limit, anchor="prior_close")
            else:
                reason = "NO_PRIOR_CLOSE" if close is None else "PRICE_OUT_OF_BOUNDS"
        rows.append(dict(row, reason=reason))
    splits = {}
    for name in ("calibration", "holdout"):
        group = [r for r in rows if r["split"] == name]
        if group:
            splits[name] = dict(dates=len(group), decisions=sum(bool(r["action"]) for r in group),
                                orders=sum(bool(r["paperOrder"]) for r in group), fills=0, netPct=None)
    return dict(splits=splits, calendar="KIND11637-CSAT20261105000216-XKRX-1217",
                cutKST="08:40", costs=dict(fees=None, tax=None, slippage=None),
                policy="OCI-A1-paper-v1", pricing=asdict(pricing), pricingHash=digest(asdict(pricing)),
                dates=len(rows), decisions=sum(bool(r["action"]) for r in rows),
                skips=sum(not r["action"] for r in rows), orders=sum(bool(r["paperOrder"]) for r in rows),
                fills=0, netPct=None, rows=rows)
