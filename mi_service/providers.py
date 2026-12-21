"""One bounded update pass. No scheduler, credential discovery or network default."""
import math
import re
from dataclasses import dataclass
from http.client import HTTPSConnection, HTTPException
from urllib.parse import urlencode, urlsplit

from .imports import FRED
from .store import (bar, daily_bar_payload_revision, day, decode, digest, encode, instant,
                    lane, local_day, minute_event, now, put, require, token, unsigned)


@dataclass(frozen=True)
class Job:
    source: str
    target: str
    date: str
    vintage: str = "initial"
    slot: str = "daily"

    def validate(self):
        token(self.target)
        token(self.vintage)
        require(day(self.date) <= local_day(now()))
        if self.source == "ohlcv":
            require(re.fullmatch(r"KR\.[0-9]{6}", self.target) or
                    self.target in ("INDEX.KOSPI", "INDEX.KOSDAQ"))
            if self.target.startswith("INDEX."):
                require(self.slot == "1d")
            if self.slot != "1d":
                require(self.target.startswith("KR."))
                require(minute_event(self.date, self.slot) <= now())
        else:
            require(self.slot == "daily")
            if self.source == "fred":
                require(self.target in FRED)
            elif self.source == "dart":
                require(self.target == "KR.010060")
            else:
                require(self.source == "perplexity" and (
                    self.target.startswith(("KR.", "SECTOR.", "THEME.")) or self.target == "GLOBAL"))

    @property
    def key(self):
        return digest(vars(self))


def request(job, key, corp=None):
    """Transient transport arguments only. Never persist, log or follow redirects."""
    job.validate()
    require(key and job.source != "ohlcv")
    if job.source == "fred":
        return ("GET", "https://api.stlouisfed.org/fred/series/observations", {},
                dict(series_id=job.target, api_key=key, file_type="json",
                     observation_start=job.date, observation_end=job.date))
    if job.source == "dart":
        require(re.fullmatch("[0-9]{8}", corp))
        d = job.date.replace("-", "")
        return ("GET", "https://opendart.fss.or.kr/api/list.json", {},
                dict(crtfc_key=key, corp_code=corp, bgn_de=d, end_de=d, page_no=1, page_count=100))
    return ("POST", "https://api.perplexity.ai/search", {"Authorization": "Bearer " + key},
            dict(query=f"{job.target} {job.date}", max_results=5, search_type="web"))


def https_transport(keys, corp=None):
    """Explicit library opt-in only. Fixed hosts, no redirects, no raw diagnostics."""
    def fetch(job, *, timeout, max_bytes):
        method, endpoint, headers, fields = request(job, keys[job.source], corp)
        url = urlsplit(endpoint)
        conn = HTTPSConnection(url.hostname, timeout=timeout)
        try:
            if method == "GET":
                conn.request(method, url.path + "?" + urlencode(fields))
            else:
                headers["Content-Type"] = "application/json"
                conn.request(method, url.path, encode(fields).encode(), headers)
            response = conn.getresponse()
            raw = response.read(max_bytes + 1) if response.status == 200 else b""
            require(keys[job.source].encode() not in raw)
            return response.status, raw
        finally:
            conn.close()
    return fetch


def normalize(job, body):
    if job.source == "ohlcv":
        require((body["entity"], body["day"], body["slot"]) == (job.target, job.date, job.slot))
        provider = token(body["provider"])
        raw = body["ohlcv"]
        if job.slot == "1d" and isinstance(raw, list) and len(raw) == 5 and raw[4] is None:
            payload = bar([*raw[:4], 0])
            payload["volume"] = None
        else:
            payload = bar(raw)
        payload["provider"] = provider
        if job.slot == "1d" and ("price_basis" in body or job.target.startswith("INDEX.")):
            price_basis = token(body["price_basis"])
            allowed = ("index_reported",) if job.target.startswith("INDEX.") else ("adjusted", "unadjusted")
            require(price_basis in allowed)
            payload["price_basis"] = price_basis
        elif "price_basis" in body:
            payload["price_basis"] = token(body["price_basis"])
        if "volume_status" in body:
            volume_status = token(body["volume_status"])
            require(volume_status in ("reported", "not_reported", "missing_from_source", "unlabeled"))
            payload["volume_status"] = volume_status
        if "session" in body:
            session = body["session"]
            require(isinstance(session, dict))
            session = dict(
                calendar_source=token(session["calendar_source"]),
                calendar_revision=token(session["calendar_revision"]),
                calendar_quality=session["calendar_quality"],
                sequence=session["sequence"],
            )
            require(session["calendar_quality"] in ("complete", "partial", "unverified"))
            require(type(session["sequence"]) is int and 0 <= session["sequence"] <= 10000000)
            if "exchange_session_close_at" in body["session"]:
                require(session["calendar_quality"] == "complete")
                session["exchange_session_close_at"] = instant(
                    body["session"]["exchange_session_close_at"])
            payload["session"] = session
        if "daily_finality" in body:
            require(job.slot == "1d" and provider == "KIS" and
                    isinstance(body["daily_finality"], dict))
            source = body["daily_finality"]
            status = token(source.get("status"))
            require(status in ("final", "provisional", "uncertified"))
            finality = {"status": status}
            if status == "final":
                require(source.get("contract_version") == "kis-daily-finality-v1")
                require(source.get("attested_by") == "KIS")
                required_text = ("attestation_ref", "attestation_field", "attestation_value",
                                 "response_revision", "exchange_session_close_at",
                                 "exchange_calendar_source", "exchange_calendar_revision",
                                 "bar_payload_revision")
                require(all(isinstance(source.get(field), str) for field in required_text))
                payload_revision = daily_bar_payload_revision(
                    job.target, job.date, job.slot, payload)
                require(source["bar_payload_revision"] == payload_revision)
                finality.update(
                    contract_version="kis-daily-finality-v1",
                    attested_by="KIS",
                    attestation_ref=token(source.get("attestation_ref")),
                    attestation_field=token(source.get("attestation_field")),
                    attestation_value=token(source.get("attestation_value")),
                    response_revision=source.get("response_revision"),
                    exchange_session_close_at=instant(source.get("exchange_session_close_at")),
                    exchange_calendar_source=token(source.get("exchange_calendar_source")),
                    exchange_calendar_revision=token(source.get("exchange_calendar_revision")),
                    bar_payload_revision=payload_revision,
                )
                require(isinstance(finality["response_revision"], str) and
                        re.fullmatch(r"[0-9a-f]{64}", finality["response_revision"]))
                require(payload.get("session") and
                        payload["session"]["calendar_quality"] == "complete" and
                        payload["session"]["calendar_source"] == finality["exchange_calendar_source"] and
                        payload["session"]["calendar_revision"] == finality["exchange_calendar_revision"] and
                        payload["session"].get("exchange_session_close_at") ==
                        finality["exchange_session_close_at"])
            payload["daily_finality"] = finality
        return "series", job.target, job.slot, payload
    if job.source == "fred":
        rows = body["observations"]
        require(isinstance(rows, list) and len(rows) == unsigned(body["count"]) <= 1)
        if not rows:
            return None
        row = rows[0]
        require(row["date"] == job.date)
        vintage = day(row["realtime_start"])
        require(vintage <= local_day(now()))
        if "realtime_end" in row:
            require(vintage <= day(row["realtime_end"]))
        if row["value"] == ".":
            return None
        require(re.fullmatch(r"[+-]?[0-9]+(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?", row["value"]))
        value = float(row["value"])
        require(math.isfinite(value))
        return "series", "FRED." + job.target, "1d", dict(value=value, realtime_start=vintage)
    if job.source == "dart":
        if body["status"] == "013":
            return "stock", job.target, "daily", {"filings": []}
        require(body["status"] == "000" and unsigned(body["total_page"]) == 1
                and unsigned(body["total_count"]) == len(body["list"]) <= 100)
        items = []
        for row in body["list"]:
            require(row["rcept_dt"] == job.date.replace("-", "") and
                    re.fullmatch("[0-9]{8,20}", row["rcept_no"]) and row["report_nm"].strip())
            items.append(dict(id=row["rcept_no"], title=row["report_nm"][:240]))
        return "stock", job.target, "daily", dict(filings=items)
    rows = body["results"]
    require(isinstance(rows, list) and len(rows) <= 5)
    if not rows:
        return None
    items = {}
    for row in rows:
        url = urlsplit(row["url"])
        require(url.scheme == "https" and url.hostname and not url.username and not url.password)
        link = url._replace(query="", fragment="").geturl()
        require(len(link) <= 1000 and row["title"].strip())
        for field in ("date", "last_updated"):
            if row.get(field):
                require(day(row[field]) <= job.date)
        items[link] = dict(title=row["title"][:240], url=link, date=row.get("date"),
                           snippet=row.get("snippet", "")[:1200])
    kind = "market" if job.target == "GLOBAL" else "stock" if job.target.startswith("KR.") else "sector"
    return kind, job.target, "daily", dict(results=list(items.values()))


def receipt(db, job, status, reason="", units=0, at=None):
    db.execute("""INSERT INTO receipts(job,source,target,day,vintage,at,status,reason,units)
                  VALUES (?,?,?,?,?,?,?,?,?)""",
               (job.key, job.source, job.target + "/" + job.slot, job.date,
                job.vintage, at or now(), status, reason, units))
    return status


def covered(db, job):
    # Complete imported chart points also satisfy an initial backfill.
    if job.vintage != "initial" or job.source not in ("fred", "ohlcv"):
        return False
    entity, slot = ("FRED." + job.target, "1d") if job.source == "fred" else (job.target, job.slot)
    return db.execute("""SELECT 1 FROM series WHERE entity=? AND day=? AND slot=?
        AND quality='complete' AND available<=? LIMIT 1""", (entity, job.date, slot, now())).fetchone()


def update(db, jobs, fetch, *, max_requests, budget, costs, fixture=True, retry=False):
    """Reserve before I/O. An uncertain dispatch never automatically repeats."""
    require((lane(db) == "fixture") == fixture)
    require(type(retry) is bool and len(set(jobs)) == len(jobs))
    require(type(max_requests) is int and type(budget) is int)
    require(len(jobs) <= 1000 and 0 <= max_requests <= 1000 and 0 <= budget <= 10**12)
    for job in jobs:
        job.validate()
        require(type(costs[job.source]) is int and costs[job.source] >= 1)
    results = []
    for job in jobs:
        previous = db.execute("SELECT status FROM receipts WHERE job=? ORDER BY seq DESC LIMIT 1",
                              (job.key,)).fetchone()
        if previous and (previous[0] in ("complete", "claimed") or
                         (previous[0] != "blocked" and not retry)):
            results.append(previous[0])
            continue
        if covered(db, job):
            with db:
                results.append(receipt(db, job, "complete", "existing_point"))
            continue
        cost = costs[job.source]
        # Stored UTC timestamps are canonical to microseconds. Julian days
        # round the final fraction of a second into the next budget day.
        claimed = now()
        since = instant(local_day(claimed) + "T00:00:00+09:00")
        used, spent = db.execute("""SELECT count(*),coalesce(sum(units),0) FROM receipts
            WHERE status='claimed' AND at>=?""", (since,)).fetchone()
        with db:
            if used >= max_requests or spent + cost > budget:
                results.append(receipt(db, job, "blocked", "daily_limit"))
                break
            receipt(db, job, "claimed", units=cost, at=claimed)
        try:
            code, raw = fetch(job, timeout=10, max_bytes=262144)
            if code != 200:
                reason = ("quota" if code == 429 else "auth" if code in (401, 403)
                          else "upstream" if 500 <= code < 600 else "http")
            else:
                require(isinstance(raw, bytes) and len(raw) <= 262144)
                normalized = normalize(job, decode(raw))
                if normalized:
                    require(len(encode(normalized[-1]).encode()) <= 32768)
                reason = "" if normalized else "no_data"
        except TimeoutError:
            reason = "timeout"
        except (OSError, HTTPException):
            reason = "transport"
        except (KeyError, ValueError, IndexError, TypeError, AttributeError, RecursionError, OverflowError):
            reason = "invalid_response"
        with db:
            if not reason:
                stamp = now()
                kind, entity, slot, payload = normalized
                origin = "fixture" if fixture else "observed" if job.date == local_day(stamp) else "late"
                put(db, kind, entity, job.date, job.source, job.vintage, origin,
                    stamp, stamp, payload, slot)
                if job.source == "fred":
                    put(db, "market", "GLOBAL", job.date, job.source, job.vintage, origin,
                        stamp, stamp, dict(payload, series=entity), job.target)
                status = "complete"
            else:
                status = "missing" if reason == "no_data" else "error"
            results.append(receipt(db, job, status, reason))
        if reason in ("quota", "auth", "timeout", "transport", "upstream"):
            break
    return results
