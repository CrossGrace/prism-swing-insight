"""One independent DAILY pass. Only the explicit archive writer can use HTTPS."""
import hashlib
import math
import re
import os
import signal
import sqlite3
import subprocess
import sys
from http.client import HTTPException
from pathlib import Path

from .delivery import OCI, check_markers, due_state
from .imports import FRED, check_tree
from .providers import Job, https_transport
from .research import CLOSE, MONTHLY, IncompleteSections, build_request, end_date, indicator, reviewed_originals, sections
from .store import (connect, day, decode, digest, encode, instant, lane, local_day,
                    now, put, require)

SOURCE = "daily.v1"
INVALID = (ValueError, TypeError, AttributeError, IndexError, KeyError, OverflowError, RecursionError)


def configure(parser):
    modes = parser.add_mutually_exclusive_group(required=True)
    modes.add_argument("--live", action="store_true")
    modes.add_argument("--fixture", type=Path)
    parser.add_argument("--day", type=day)
    parser.add_argument("--late", action="store_true")
    parser.add_argument("--summary-units", type=int)
    parser.add_argument("--global-original", action="append", nargs=2, metavar=("HTTPS_URL", "RELEASE_AT"))
    parser.add_argument("--only", choices=sorted(FRED | {"GLOBAL", OCI}))
    parser.add_argument("--retry", action="store_true")
    for name in ("max-requests", "budget", "agent-units"):
        parser.add_argument("--" + name, type=int, required=True)


def calendar(date):
    script = Path(__file__).resolve().parents[1] / "tools/market_intelligence_calendar.py"
    p = subprocess.run([sys.executable, "-B", script, "--start", date, "--end", date, "--include-close"],
                       env={"PATH": os.defpath}, capture_output=True, timeout=20, check=True)
    return decode(p.stdout)


def schedule(rows, date, at):
    require(isinstance(rows, list) and len(rows) <= 1)
    if not rows:
        return None, None, None, "not_due"
    session, = rows
    opened = instant(session["marketOpen"])
    close = instant(session["usClose"])
    require(session["date"] == local_day(opened) == date and day(session["usSession"]) < date
            and close < opened and close[:10] == session["usSession"])
    due = instant(date + "T08:50:00+09:00")
    cutoff = min(opened, instant(date + "T09:00:00+09:00"))
    require(close < due)
    return session, due, cutoff, due_state(due, None, at)


def replay(data, job):
    item = data["responses"][job.target]
    if item == "timeout":
        raise TimeoutError
    if type(item) is int:
        return item, b""
    return 200, encode(item).encode()


def timeout(*_):
    raise TimeoutError


def fetch(job, context, data, keys):
    if data is not None:
        return replay(data, job)
    previous = signal.signal(signal.SIGALRM, timeout)
    seconds = 90 if job.source == "agent" else 15
    try:
        signal.alarm(seconds)
        return https_transport(keys, context, build=build_request)(
            job, timeout=seconds, max_bytes=262144)
    finally:
        signal.alarm(0)
        signal.signal(signal.SIGALRM, previous)


def pair_revision(date, phase, payloads, received):
    return digest([date, phase, payloads, received])


def write_pair(db, date, phase, payloads, received, fixture, stamp):
    origin = "fixture" if fixture else "late" if phase == "late" else "reconstructed"
    version = pair_revision(date, phase, payloads, received)
    indicators = [payloads[k] for k in sorted(FRED)]
    for entity in ("GLOBAL", OCI):
        stock = entity == OCI
        content = payloads[entity] if stock else dict(items=payloads[entity], provider="Perplexity")
        report = dict(phase=phase, provider="Perplexity" if stock else "FRED",
                      **({"sections": content} if stock else {"indicators": indicators}))
        for kind, value in (("stock" if stock else "market", report),
                            ("summary", dict(phase=phase, content=content))):
            require(put(db, kind, entity, date, "DAILY", version, origin,
                        received[entity], stamp, value))
    for point in indicators:
        save_point(db, date, point, fixture, stamp)


def save_point(db, date, point, fixture, stamp):
    # The pair and standalone normalization share one immutable revision key.
    return put(db, "series", "FRED." + point["id"], point["observationDate"], "DAILY",
               digest([date, point]), "fixture" if fixture else "late",
               point["capturedAt"], stamp, point, "1d")


def normalize_fred(db, report, archive):
    """Offline only. Re-project accepted DAILY inputs, never infer a pair or publication."""
    fixture = lane(db) == "fixture"
    require(lane(db) == ("archive" if archive else "fixture"))
    stamp = now()
    require(day(report) <= local_day(stamp))
    saved, targets, receipts = 0, set(), []
    with db:
        db.execute("BEGIN IMMEDIATE")
        rows = db.execute(f"""SELECT r.*,d.* FROM receipts r JOIN daily_attempt_v1 d USING(seq)
            WHERE source=? AND day=? AND status='complete' AND target IN ({','.join('?' for _ in FRED)})
            ORDER BY seq LIMIT 33""", (SOURCE, report, *sorted(FRED))).fetchall()
        require(0 < len(rows) <= 32)
        for row in rows:
            target, received = row["target"], row["received_at"]
            require(row["job"] == digest([SOURCE, report, target]) and row["reason"] == "accepted"
                    and row["http_status"] == 200 and row["due_state"] == "due"
                    and row["due_at"] == instant(report+"T08:50:00+09:00")
                    and row["due_at"] <= received <= row["at"] <= stamp
                    and instant(received) == received and instant(row["at"]) == row["at"])
            for key in ("response_sha256", "session_sha256"):
                require(re.fullmatch("[0-9a-f]{64}", row[key]))
            require(row["session_sha256"] == rows[0]["session_sha256"])
            point = decode(row["payload"])
            observed = day(point["observationDate"])
            require(observed < report and (target not in MONTHLY or observed.endswith("-01"))
                    and day(point["realtime_start"]) <= local_day(received)
                    and type(point["value"]) is float and math.isfinite(point["value"])
                    and point["status"] in ("current", "stale"))
            require(point == dict(id=target, source="FRED", observationDate=observed,
                                  capturedAt=received, publishedAt=None, status=point["status"],
                                  url="https://fred.stlouisfed.org/series/" + target,
                                  realtime_start=point["realtime_start"], value=point["value"]))
            saved += save_point(db, report, point, fixture, stamp)
            targets.add(target)
            receipts.append(row["seq"])
    return dict(reportDate=report, inserted=saved, receipts=receipts, missing=sorted(FRED-targets),
                decisionEligible=False, requests=0)


def exceeds_limit(db, args, started, units):
    since = instant(local_day(started) + "T00:00:00+09:00")
    used, spent = db.execute("""SELECT count(*),coalesce(sum(units),0) FROM receipts
        WHERE status='claimed' AND at>=?""", (since,)).fetchone()
    return used >= args.max_requests or spent + units > args.budget


def collect(args):
    units = getattr(args, "summary_units", None)
    require(not getattr(args, "only", None) or (units is None and not args.global_original))
    require(units is None or 1 <= units <= 10**9)
    require(1 <= args.max_requests <= 1000 and 1 <= args.agent_units <= 10**9
            and 1 <= args.budget <= 10**12)
    data = None
    if not args.live:
        require(args.fixture.is_file() and not args.fixture.is_symlink())
        with args.fixture.open("rb") as f:
            raw = f.read(1048577)
        require(len(raw) <= 1048576)
        data = decode(raw)
        require(isinstance(data, dict))

    def clock():
        return now() if args.live else instant(data["at"])

    with connect(args.root, write=True) as db:
        require(lane(db) == ("archive" if args.live else "fixture"))
        result = run(db, args, data, clock)
        if units is None or result["status"] != "complete":
            return result
        from .luna import reserve
        try:
            pending = reserve(db, result["seq"], args, data, clock)
        except sqlite3.Error:
            pending = dict(status="error", reason="summary_storage", requests=None)

    # Exit both the SQLite connection and the exclusive file lock before HTTPS.
    result["summary"] = pending() if callable(pending) else pending
    sent = result["summary"]["requests"]
    result["requests"] = None if sent is None else result["requests"] + sent
    return result


def run(db, args, data, clock):
    only = getattr(args, "only", None)
    start = clock()
    date = args.day or local_day(start)
    require(date <= local_day(start))
    with db:
        db.execute("""CREATE TABLE IF NOT EXISTS daily_attempt_v1(
            seq INTEGER PRIMARY KEY REFERENCES receipts(seq), due_state TEXT, due_at TEXT,
            received_at TEXT, http_status INTEGER, response_sha256 TEXT, session_sha256 TEXT,
            payload TEXT)""")
        db.execute("""CREATE TABLE IF NOT EXISTS daily_calendar_v1(
            day TEXT, checked TEXT, market_open TEXT, market_close TEXT, us_session TEXT,
            us_close TEXT, due TEXT, PRIMARY KEY(day,checked))""")
        db.execute("""CREATE TABLE IF NOT EXISTS daily_sections_v1(
            seq INTEGER PRIMARY KEY REFERENCES receipts(seq), sections TEXT NOT NULL)""")
    state, due, session = "unknown", None, None
    count = 0

    def key(target):
        return digest([SOURCE, date, target])

    def last(target):
        return db.execute("""SELECT r.status,d.* FROM receipts r JOIN daily_attempt_v1 d USING(seq)
            WHERE job=? ORDER BY seq DESC LIMIT 1""", (key(target),)).fetchone()

    def record(target, status, reason, units=0, received=None, code=None, sha=None, payload=None):
        written = clock()
        if status == "partial" and (written < received or local_day(written) != date):
            status, payload = "missing", None
        seq = db.execute("""INSERT INTO receipts(job,source,target,day,vintage,at,status,reason,units)
            VALUES (?,?,?,?,?,?,?,?,?)""",
            (key(target), SOURCE, target, date, "initial", written, status, reason, units)).lastrowid
        db.execute("INSERT INTO daily_attempt_v1 VALUES (?,?,?,?,?,?,?,?)",
                   (seq, state, due, received, code, sha, digest(session) if session else None,
                    encode(payload) if payload else None))
        return dict(seq=seq, status=status, reason=reason, requests=count, due_state=state)

    def validate_payload(item, received, stages):
        stages["validation_stage"] = "normalized_provenance"
        check_tree(item, not args.live, [])
        check_markers(item, received, not args.live)
        stages["validation_stage"] = "size_or_secret"
        encoded = encode(item).encode()
        require(len(encoded) <= 31500 and all(k.encode() not in encoded for k in keys.values()))

    def stop(status, reason):
        with db:
            return record("check." + only if only else "pair", status, reason)

    prior = None if only else last("pair")
    if prior and prior["status"] == "complete":
        return dict(status="complete", seq=prior["seq"], requests=0, due_state="due")
    try:
        rows = calendar(date) if args.live else data["sessions"]
        session, due, cutoff, state = schedule(rows, date, start)
        # Keep the existing session hash stable for cached DAILY inputs.
        session = dict(session) if session else None
        close = session.pop("marketClose", None) if session else None
        if close is not None:
            close = instant(close)
            require(instant(session["marketOpen"]) < close and local_day(close) == date)
        with db:
            db.execute("INSERT OR IGNORE INTO daily_calendar_v1 VALUES (?,?,?,?,?,?,?)",
                       (date, clock(), instant(session["marketOpen"]) if session else None, close,
                        session["usSession"] if session else None,
                        instant(session["usClose"]) if session else None, due))
    except INVALID + (OSError, subprocess.SubprocessError):
        return stop("unknown", "calendar")
    if state == "not_due":
        return stop(state, "early" if session else "closed")
    if start >= cutoff and not args.late:
        return stop("missing", "window_closed")
    if not only and db.execute("""SELECT 1 FROM records WHERE day=? AND source='DAILY' AND
        ((kind='market' AND entity='GLOBAL') OR (kind='stock' AND entity=?))""",
                  (date, OCI)).fetchone():
        return stop("blocked", "existing_daily")
    originals = None
    refs = getattr(args, "global_original", None)
    if refs:
        if not (args.late and args.retry and date == local_day(start)
                and start >= max(cutoff, instant(session["marketOpen"]))):
            return stop("blocked", "originals_window")
        originals = reviewed_originals(refs, session)
        if not all((row := last(k)) and row["status"] == "complete" and row["payload"] for k in FRED):
            return stop("blocked", "fred_cache_required")
        previous = last("GLOBAL")
        if not previous or previous["status"] not in ("missing", "partial", "error"):
            return stop("blocked", "originals_retry_required")
    keys = {}
    if args.live:
        keys = dict(fred=os.getenv("FRED_API_KEY"), agent=os.getenv("PERPLEXITY_API_KEY"))
        if only:
            name = "fred" if only in FRED else "agent"
            keys = {name: keys[name]}
        if not all(k and k.isascii() and k.isprintable() and not any(c.isspace() for c in k)
                   for k in keys.values()):
            return stop("blocked", "configuration")

    if not only:
        with db:
            record("pair", "running", "started")
    payloads, received = {}, {}
    for target in ([only] if only else [*sorted(FRED), "GLOBAL", OCI]):
        job = (Job("fred", target, end_date(target, session)) if target in FRED
               else Job("agent", target, date))
        previous = last(target)
        if previous:
            if (previous["session_sha256"] != digest(session) or
                    (previous["received_at"] and previous["received_at"] > clock())):
                return stop("blocked", "calendar_or_clock_changed")
            if previous["status"] == "complete":
                cached = decode(previous["payload"])
                if only:
                    # A successful HTTP response can still carry the prior close.
                    if not (args.retry and target in CLOSE and cached["observationDate"] < job.date):
                        return dict(status="source_saved", target=only, requests=0, seq=previous["seq"])
                else:
                    payloads[target] = cached
                    received[target] = previous["received_at"]
                    continue
            if previous["status"] == "claimed":
                return stop("blocked", "dispatch_uncertain")
            if not args.retry:
                return stop("incomplete", "retry_required")
        started = clock()
        if originals and local_day(started) != date:
            return stop("blocked", "originals_window")
        if started >= cutoff and not args.late:
            return stop("missing", "window_closed")
        units = 1 if target in FRED else args.agent_units
        if exceeds_limit(db, args, started, units):
            return stop("blocked", "daily_limit")
        with db:
            record(target, "claimed", "reserved", units)
        count += 1
        code = sha = at = value = partial = None
        display, verified = {}, []
        diagnostics = {"validation_stage": "transport_contract"}
        try:
            context = [payloads[k] for k in sorted(FRED) if k in payloads], started
            reviewed = originals if target == "GLOBAL" else None
            if reviewed:
                context = (*context, reviewed)
            code, raw = fetch(job, context, data, keys)
            at = clock()
            sha = hashlib.sha256(raw).hexdigest() if code == 200 and len(raw) <= 262144 else None
            if code != 200:
                reason = ("quota" if code == 429 else "auth" if code in (401, 403)
                          else "upstream" if code >= 500 else "http")
            else:
                diagnostics["validation_stage"] = "size_or_clock"
                require(started <= at and len(raw) <= 262144)
                diagnostics["validation_stage"] = "response_json"
                body = decode(raw)
                require(isinstance(body, dict))
                if args.live:
                    diagnostics["validation_stage"] = "response_provenance"
                    check_markers(body, at, False)
                    require(not any(body.get(k) for k in ("fixture", "synthetic", "mock", "simulation")))
                diagnostics["validation_stage"] = "provider_payload"
                same_day = (args.late and start >= max(cutoff, instant(session["marketOpen"]))
                            and date == local_day(start) == local_day(started) == local_day(at))
                require(not reviewed or same_day)
                item = (indicator(job, body, at) if target in FRED else
                        sections(target, body, date, started, diagnostics,
                                 display=display if same_day else None, originals=reviewed, verified=verified))
                if item:
                    validate_payload(item, at, diagnostics)
                value = item
                reason = "accepted" if value else "no_data"
        except TimeoutError:
            reason = "timeout"
        except (OSError, HTTPException):
            reason = "transport"
        except IncompleteSections:
            # Keep independently validated sections outside the pair and Luna cache.
            if verified:
                try:
                    validate_payload(verified, at, {})
                except INVALID:
                    verified.clear()
            if display:
                try:
                    validate_payload(display, at, {})
                    partial = display
                except INVALID:
                    pass
            reason = (diagnostics["coverage"] if set(diagnostics["unavailable"].values()) == {"missing"}
                      else "invalid_response")
        except INVALID:
            reason = "invalid_response"
        with db:
            status = "complete" if value else "missing" if reason == "no_data" else "error"
            detail = reason
            if "unavailable" in diagnostics:
                status = "partial" if partial else "missing"
                detail = diagnostics["coverage"] + ":" + ",".join(
                    f"{name}={why}" for name, why in diagnostics["unavailable"].items())
            elif reason == "invalid_response":
                detail = "invalid_response:" + diagnostics["validation_stage"]
            if reviewed and value:
                detail = "accepted_originals"
            receipt = record(target, status, detail, received=at, code=code, sha=sha, payload=value or partial)
            if verified and receipt["status"] in ("partial", "missing"):
                db.execute("INSERT INTO daily_sections_v1 VALUES (?,?)",
                           (receipt["seq"], encode(verified)))
            if not value:
                result = receipt if only else record("pair", "incomplete", reason)
                if reason == "invalid_response" or "unavailable" in diagnostics:
                    result.update(diagnostics, failed_target=target)
                    if receipt["status"] == "partial":
                        result["display_sections"] = sorted(partial)
                return result
        if only:
            return dict(status="source_saved", target=only, requests=count, seq=receipt["seq"])
        payloads[target], received[target] = value, at

    stamp = clock()
    if stamp >= cutoff and not args.late:
        return stop("incomplete", "cutoff_crossed")
    phase = "preopen" if stamp < cutoff else "late"
    try:
        with db:
            db.execute("BEGIN IMMEDIATE")
            write_pair(db, date, phase, payloads, received, not args.live, stamp)
            result = record("pair", "complete", phase)
            if phase == "preopen" and clock() >= cutoff:
                raise TimeoutError
            return result
    except TimeoutError:
        return stop("incomplete", "cutoff_crossed")
    except (ValueError, sqlite3.IntegrityError):
        return stop("error", "pair_conflict")
