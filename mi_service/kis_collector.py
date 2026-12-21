"""Opt-in, bounded KIS daily/OCI-minute reader for a private MI archive.

This module never imports a trading agent or places an order.  Its KIS adapter
uses KisSource's existing read-only market-data client.  Callers inject a
calendar and provider in tests; the live CLI requires explicit write/network
flags and a dated exchange calendar.
"""
from __future__ import annotations

import math
import numbers
import re
import time as time_module
from dataclasses import dataclass
from datetime import date, datetime, time, timedelta
from pathlib import Path
from zoneinfo import ZoneInfo

from .store import (bar, connect, decode, digest, instant, lane, local_day,
                    now, put, require, token)

KST = ZoneInfo("Asia/Seoul")
MAX_LOOKBACK_DAYS = 750
MAX_DAILY_WINDOWS = 4
MAX_MINUTE_PAGES = 4
MAX_MINUTE_ROWS_PER_PAGE = 120
MAX_CYCLE_REQUESTS = 3 * MAX_DAILY_WINDOWS + MAX_MINUTE_PAGES
MAX_ROWS_PER_CYCLE = 3000
OVERLAP_SESSIONS = 3
MINUTE_ROUTE = "/uapi/domestic-stock/v1/quotations/inquire-time-dailychartprice"
MINUTE_TR_ID = "FHKST03010230"
SAME_DAY_MINUTE_ROUTE = "/uapi/domestic-stock/v1/quotations/inquire-time-itemchartprice"
SAME_DAY_MINUTE_TR_ID = "FHKST03010200"
DAILY_TARGETS = ("KR.010060", "INDEX.KOSPI", "INDEX.KOSDAQ")


@dataclass(frozen=True)
class Session:
    date: str
    sequence: int
    open: str
    close: str

    @property
    def open_at(self):
        return instant(f"{self.date}T{self.open}:00+09:00")

    @property
    def close_at(self):
        return instant(f"{self.date}T{self.close}:00+09:00")


class SessionCalendar:
    """Explicit complete KRX sessions; missing coverage is never inferred."""

    def __init__(self, payload):
        require(isinstance(payload, dict))
        self.source = token(payload["source"])
        self.revision = token(payload["revision"])
        require(self.source.startswith("KRX"))
        self.first = date.fromisoformat(payload["coverage"]["from"]).isoformat()
        self.last = date.fromisoformat(payload["coverage"]["to"]).isoformat()
        require(self.first <= self.last)
        raw_sessions = payload["sessions"]
        require(isinstance(raw_sessions, list) and 1 <= len(raw_sessions) <= 5000)
        parsed = []
        for row in raw_sessions:
            require(isinstance(row, dict))
            session = Session(date.fromisoformat(row["date"]).isoformat(), row["sequence"],
                              row["open"], row["close"])
            require(type(session.sequence) is int and session.sequence >= 0)
            require(re.fullmatch(r"\d{2}:\d{2}", session.open) and
                    re.fullmatch(r"\d{2}:\d{2}", session.close))
            open_at, close_at = datetime.fromisoformat(session.open_at), datetime.fromisoformat(session.close_at)
            require(session.date == row["date"] and self.first <= session.date <= self.last)
            require(open_at < close_at)
            parsed.append(session)
        require(parsed == sorted(parsed, key=lambda item: item.date))
        require(len({item.date for item in parsed}) == len(parsed))
        for prior, current in zip(parsed, parsed[1:]):
            require(current.sequence == prior.sequence + 1)
        self.sessions = tuple(parsed)
        self.by_date = {item.date: item for item in parsed}

    @classmethod
    def load(cls, path):
        source = Path(path)
        require(source.is_file() and not source.is_symlink() and source.stat().st_size <= 2_000_000)
        payload = decode(source.read_bytes())
        return cls(payload)

    def covers(self, day_key):
        return self.first <= day_key <= self.last

    def session(self, day_key):
        require(self.covers(day_key))
        return self.by_date.get(day_key)

    def between(self, start, end):
        require(self.covers(start) and self.covers(end) and start <= end)
        return [item for item in self.sessions if start <= item.date <= end]

    def previous_session(self, day_key):
        require(self.covers(day_key))
        return next((item for item in reversed(self.sessions) if item.date <= day_key), None)


def _safe_number(value, *, allow_missing=False):
    if value is None or (isinstance(value, float) and math.isnan(value)) or value == "":
        require(allow_missing)
        return None
    require(isinstance(value, numbers.Real) and not isinstance(value, bool) and math.isfinite(value))
    return float(value)


def _day(value):
    if isinstance(value, datetime):
        value = value.date()
    elif not isinstance(value, date):
        value = date.fromisoformat(str(value)[:10])
    return value.isoformat()


class KisReadOnlyProvider:
    """Thin, read-only use of the repository's existing KIS market adapter."""

    def __init__(self, source=None, *, pause_seconds=0.5, sleeper=time_module.sleep):
        if source is None:
            from cores.market_data.kis_source import KisSource

            source = KisSource()
        require(type(pause_seconds) in (int, float) and 0 <= pause_seconds <= 2)
        self.source = source
        self.pause_seconds = float(pause_seconds)
        self.sleeper = sleeper
        self.requests = 0
        original_fetch = source._fetch

        def counted_fetch(*args, **kwargs):
            self.requests += 1
            return original_fetch(*args, **kwargs)

        # Count each bounded endpoint window without changing the shared source
        # implementation or its existing auth/rate-limit handling.
        source._fetch = counted_fetch

    def _pause(self):
        if self.pause_seconds:
            self.sleeper(self.pause_seconds)

    def daily(self, entity, start, end):
        start_compact, end_compact = start.replace("-", ""), end.replace("-", "")
        if entity == "KR.010060":
            frame = self.source.price_history("010060", start_compact, end_compact,
                                              adjusted=False, max_windows=MAX_DAILY_WINDOWS)
            basis = "unadjusted"
        elif entity == "INDEX.KOSPI":
            frame = self.source.index_history("1001", start_compact, end_compact,
                                              max_windows=MAX_DAILY_WINDOWS)
            basis = "index_reported"
        elif entity == "INDEX.KOSDAQ":
            frame = self.source.index_history("2001", start_compact, end_compact,
                                              max_windows=MAX_DAILY_WINDOWS)
            basis = "index_reported"
        else:
            raise ValueError("unsupported KIS daily entity")
        self._pause()
        rows = []
        for index, row in frame.iterrows():
            rows.append(dict(date=_day(index), open=row.get("Open"), high=row.get("High"),
                             low=row.get("Low"), close=row.get("Close"), volume=row.get("Volume"),
                             price_basis=basis))
        return rows

    def minutes(self, entity, day_key, through, *, same_day=False):
        if entity != "KR.010060":
            raise ValueError("KIS minute history is enabled only for OCI")
        require(re.fullmatch(r"\d{6}", through))
        if same_day:
            actual_now = datetime.fromisoformat(now()).astimezone(KST)
            require(day_key == actual_now.date().isoformat())
            last_completed = (actual_now.replace(second=0, microsecond=0) - timedelta(minutes=1)).strftime("%H%M") + "00"
            require("090000" <= through <= last_completed)
            body = self.source._fetch(SAME_DAY_MINUTE_ROUTE, SAME_DAY_MINUTE_TR_ID, {
                "FID_COND_MRKT_DIV_CODE": "J",
                "FID_INPUT_ISCD": "010060",
                "FID_INPUT_HOUR_1": through,
                "FID_PW_DATA_INCU_YN": "Y",
                "FID_ETC_CLS_CODE": "",
            })
            page = getattr(body, "output2", None) or []
            require(isinstance(page, list) and len(page) <= 30)
            collected = {}
            # KIS documents that output2[0].cntg_vol can repeat the previous
            # minute until the first trade in the current minute. Never persist
            # this ambiguous row, even when the quote price itself looks valid.
            for row in page[1:]:
                if str(row.get("stck_bsop_date", "")) != day_key.replace("-", ""):
                    continue
                stamp = str(row.get("stck_cntg_hour", ""))
                require(re.fullmatch(r"\d{6}", stamp) and stamp.endswith("00"))
                if stamp > through:
                    continue
                if stamp not in collected:
                    collected[stamp] = row
            self._pause()
            return [dict(date=day_key, time=stamp, open=row.get("stck_oprc"),
                         high=row.get("stck_hgpr"), low=row.get("stck_lwpr"),
                         close=row.get("stck_prpr"), volume=row.get("cntg_vol"))
                    for stamp, row in sorted(collected.items())]

        cursor = through
        collected = {}
        for _ in range(MAX_MINUTE_PAGES):
            body = self.source._fetch(MINUTE_ROUTE, MINUTE_TR_ID, {
                "FID_COND_MRKT_DIV_CODE": "J",
                "FID_INPUT_ISCD": "010060",
                "FID_INPUT_HOUR_1": cursor,
                "FID_INPUT_DATE_1": day_key.replace("-", ""),
                "FID_PW_DATA_INCU_YN": "N",
                # Explicitly request real ticks only. The official example
                # leaves this blank; the API Portal's enum was not accessible
                # in this session, so a rejected value fails closed.
                "FID_FAKE_TICK_INCU_YN": "N",
            })
            page = getattr(body, "output2", None) or []
            require(isinstance(page, list) and len(page) <= MAX_MINUTE_ROWS_PER_PAGE)
            fresh = []
            for row in page:
                if str(row.get("stck_bsop_date", "")) != day_key.replace("-", ""):
                    continue
                stamp = str(row.get("stck_cntg_hour", ""))
                require(re.fullmatch(r"\d{6}", stamp) and stamp.endswith("00"))
                if stamp > through:
                    continue
                if stamp not in collected:
                    collected[stamp] = row
                    fresh.append(stamp)
            self._pause()
            if not fresh:
                break
            earliest = min(fresh)
            if earliest <= "090000":
                break
            # The KIS endpoint accepts a time cursor. Repeating the boundary is
            # safe because rows are keyed by the source's exact HHMMSS label.
            cursor = earliest
        return [dict(date=day_key, time=stamp, open=row.get("stck_oprc"),
                     high=row.get("stck_hgpr"), low=row.get("stck_lwpr"),
                     close=row.get("stck_prpr"), volume=row.get("cntg_vol"))
                for stamp, row in sorted(collected.items())]


def _stored_cursor(db, entity, basis, cutoff):
    rows = db.execute("""SELECT day,payload FROM series
        WHERE entity=? AND source='ohlcv' AND slot='1d' AND quality IN ('complete','partial')
          AND available<=? AND day<=?
        ORDER BY day DESC,available DESC,captured DESC,inserted DESC,id DESC LIMIT 1000""",
        (entity, cutoff, local_day(cutoff)))
    for row in rows:
        payload = decode(row["payload"])
        if payload.get("provider") == "KIS" and payload.get("price_basis") == basis:
            return row["day"]
    return None


def _overlap_start(calendar, last_day, initial_start, today):
    if last_day is None:
        return initial_start
    require(calendar.covers(last_day))
    sessions = calendar.between(calendar.first, today)
    index = next((i for i, session in enumerate(sessions) if session.date == last_day), None)
    require(index is not None)
    return sessions[max(0, index - OVERLAP_SESSIONS + 1)].date


def _daily_payload(entity, row, session, calendar, captured, today):
    basis = "unadjusted" if entity == "KR.010060" else "index_reported"
    values = [_safe_number(row.get(key)) for key in ("open", "high", "low", "close")]
    volume = _safe_number(row.get("volume"), allow_missing=True)
    item = bar([*values, 0 if volume is None else volume])
    item["volume"] = volume
    item.update(provider="KIS", price_basis=basis,
                volume_status="missing_from_source" if volume is None else "reported",
                session=dict(calendar_source=calendar.source, calendar_revision=calendar.revision,
                             calendar_quality="complete", sequence=session.sequence,
                             exchange_session_close_at=session.close_at))
    day_key = session.date
    if day_key == today:
        item["daily_finality"] = {"status": "provisional" if captured < session.close_at else "uncertified"}
    else:
        require(session.close_at <= captured)
    return item


def _minute_payload(row, session, calendar):
    stamp = str(row.get("time", ""))
    require(re.fullmatch(r"\d{6}", stamp) and stamp.endswith("00"))
    minute = time(int(stamp[:2]), int(stamp[2:4]))
    require(time.fromisoformat(session.open) <= minute < time.fromisoformat(session.close))
    values = [_safe_number(row.get(key)) for key in ("open", "high", "low", "close")]
    volume = _safe_number(row.get("volume"), allow_missing=True)
    item = bar([*values, 0 if volume is None else volume])
    item["volume"] = volume
    item.update(provider="KIS", price_basis="unadjusted",
                volume_status="missing_from_source" if volume is None else "reported",
                source_time_label=stamp,
                time_label_semantics="provider_label_unverified",
                minute_finality="uncertified",
                session=dict(calendar_source=calendar.source, calendar_revision=calendar.revision,
                             calendar_quality="complete", sequence=session.sequence,
                             exchange_session_close_at=session.close_at))
    return item


def collect_once(root, calendar, provider, *, lookback_days=240, collect_minutes=True,
                 started_at=None):
    """Fetch outside the writer lock, then append the whole cycle atomically.

    Default indicators are appended in the same transaction as canonical daily
    candles. They remain a derived cache: readers verify the exact input
    watermark and fall back to calculation when no matching materialization exists.
    """
    require(type(lookback_days) is int and 1 <= lookback_days <= MAX_LOOKBACK_DAYS)
    started = instant(started_at or now())
    current = datetime.fromisoformat(started).astimezone(KST)
    today = current.date().isoformat()
    require(calendar.covers(today))
    require(type(collect_minutes) is bool)
    requests_before = getattr(provider, "requests", 0)
    initial_start = max(calendar.first, (current.date() - timedelta(days=lookback_days - 1)).isoformat())
    require(calendar.covers(initial_start))
    expected_end = calendar.between(initial_start, today)
    require(expected_end)

    with connect(root) as db:
        require(lane(db) == "archive")
        cursors = {entity: _stored_cursor(db, entity,
                   "unadjusted" if entity == "KR.010060" else "index_reported", started)
                   for entity in DAILY_TARGETS}

    fetched = []
    daily_results = []
    total_rows = 0
    for entity in DAILY_TARGETS:
        last_day = cursors[entity]
        start = _overlap_start(calendar, last_day, initial_start, today)
        rows = provider.daily(entity, start, today)
        receipt_at = instant(now())
        session_by_day = {item.date: item for item in calendar.between(start, today)}
        normalized = {}
        for row in rows:
            day_key = _day(row["date"])
            require(day_key in session_by_day and day_key <= local_day(receipt_at))
            basis = "unadjusted" if entity == "KR.010060" else "index_reported"
            require(row.get("price_basis", basis) == basis)
            session = session_by_day[day_key]
            payload = _daily_payload(entity, row, session, calendar, receipt_at, today)
            key = (entity, day_key)
            if key in normalized:
                require(normalized[key][0] == payload)
                continue
            normalized[key] = (payload, session)
        require(len(normalized) <= MAX_ROWS_PER_CYCLE)
        expected = [item.date for item in calendar.between(start, today) if item.close_at <= receipt_at]
        missing = [day_key for day_key in expected if (entity, day_key) not in normalized]
        for (_, day_key), (payload, session) in normalized.items():
            values = [payload.get(k) for k in ("open", "high", "low", "close", "volume")]
            vintage = "kis-" + digest([entity, day_key, "1d", payload])[:32]
            origin = "observed" if day_key == local_day(receipt_at) else "late"
            quality = "partial" if day_key == today else "complete"
            fetched.append(("series", entity, day_key, "ohlcv", vintage, origin,
                            receipt_at, receipt_at, payload, "1d", quality))
        total_rows += len(normalized)
        daily_results.append(dict(entity=entity, requestedFrom=start, requestedTo=today,
                                  rows=len(normalized), missingSessions=missing,
                                  overlapFrom=last_day))

    minute_result = dict(entity="KR.010060", date=None, rows=0, quality="partial")
    if collect_minutes:
        covered_session = calendar.session(today)
        session = None
        same_day_open = bool(covered_session and
                             time.fromisoformat(covered_session.open) <= current.time() <
                             time.fromisoformat(covered_session.close))
        if covered_session and current.time() >= time.fromisoformat(covered_session.open):
            session = covered_session
        elif covered_session:
            session = next((item for item in reversed(calendar.sessions)
                            if item.date < today), None)
        else:
            session = calendar.previous_session(today)
        require(session is not None)
        if session.date == today and same_day_open:
            through_at = current.replace(second=0, microsecond=0) - timedelta(minutes=1)
            through = through_at.strftime("%H%M") + "00"
            if through < session.open.replace(":", "") + "00":
                rows = []
            else:
                rows = provider.minutes("KR.010060", session.date, through, same_day=True)
        else:
            through = session.close.replace(":", "") + "00"
            rows = provider.minutes("KR.010060", session.date, through)
        receipt_at = instant(now())
        normalized = {}
        for row in rows:
            require(_day(row["date"]) == session.date)
            payload = _minute_payload(row, session, calendar)
            label = payload["source_time_label"]
            require(label <= through)
            require(instant(f"{session.date}T{label[:2]}:{label[2:4]}:{label[4:6]}+09:00") <= receipt_at)
            slot = "1m:" + label[:4] + "00"
            key = (session.date, slot)
            if key in normalized:
                require(normalized[key][0] == payload)
                continue
            normalized[key] = (payload, slot)
        require(len(normalized) <= MAX_ROWS_PER_CYCLE)
        for (day_key, slot), (payload, _) in normalized.items():
            values = [payload.get(k) for k in ("open", "high", "low", "close", "volume")]
            vintage = "kis-" + digest(["KR.010060", day_key, slot, payload])[:32]
            origin = "observed" if day_key == local_day(receipt_at) else "late"
            fetched.append(("series", "KR.010060", day_key, "ohlcv", vintage, origin,
                            receipt_at, receipt_at, payload, slot, "partial"))
        total_rows += len(normalized)
        minute_result.update(date=session.date, rows=len(normalized), through=through,
                             route="same_day" if same_day_open and session.date == today else "dated")

    require(total_rows <= MAX_ROWS_PER_CYCLE)
    requests_after = getattr(provider, "requests", 0)
    requests_used = requests_after - requests_before
    require(type(requests_used) is int and 0 <= requests_used <= MAX_CYCLE_REQUESTS)
    from .indicators import materialize_default
    from .store import ensure_indicator_materializations

    materialization_rows = 0
    materialization_inputs = 0
    with connect(root, write=True) as db:
        require(lane(db) == "archive")
        with db:
            db.execute("BEGIN IMMEDIATE")
            ensure_indicator_materializations(db)
            inserted = sum(put(db, *item) for item in fetched)
            # Establish the knowledge cutoff after canonical inserts so this
            # ingest can materialize its just-written rows without admitting
            # rows inserted after this collector transaction's cutoff.
            materialization_cutoff = instant(now())
            for entity in DAILY_TARGETS:
                basis = "unadjusted" if entity == "KR.010060" else "index_reported"
                origins = [row[0] for row in db.execute("""SELECT DISTINCT origin FROM series
                    WHERE entity=? AND source='ohlcv' AND slot='1d' AND day<=? AND available<=?""",
                    (entity, local_day(materialization_cutoff), materialization_cutoff))]
                for origin in origins:
                    result = materialize_default(db, entity=entity, origin=origin,
                                                 price_basis=basis, cutoff=materialization_cutoff)
                    materialization_rows += result["insertedRows"]
                    materialization_inputs += result["inputRows"]
    return dict(calendarSource=calendar.source, calendarRevision=calendar.revision,
                daily=daily_results, minutes=minute_result,
                fetchedRows=total_rows, insertedRows=inserted,
                providerRequests=requests_used,
                maxProviderRequests=MAX_CYCLE_REQUESTS,
                indicators="materialized_default_on_ingest",
                indicatorMaterializationRows=materialization_rows,
                indicatorInputRows=materialization_inputs,
                schemaMigration=False)


def run_bounded(root, calendar, provider, *, lookback_days=240, collect_minutes=True,
                repeat_seconds=None, max_runs=1, sleeper=time_module.sleep):
    """Optional finite local schedule; callers must opt in explicitly at CLI."""
    require(type(max_runs) is int and 1 <= max_runs <= 8)
    if repeat_seconds is None:
        require(max_runs == 1)
    else:
        require(type(repeat_seconds) is int and 30 <= repeat_seconds <= 3600)
        require(repeat_seconds * max_runs <= 86400)
    results = []
    failures = 0
    for index in range(max_runs):
        try:
            result = collect_once(root, calendar, provider, lookback_days=lookback_days,
                                  collect_minutes=collect_minutes)
            failures = 0
        except Exception:
            failures += 1
            result = dict(error="collection_failed", retryBackoffSeconds=min(60, 2 ** min(failures, 6)))
        results.append(result)
        if repeat_seconds is not None and index + 1 < max_runs:
            sleeper(max(repeat_seconds, result.get("retryBackoffSeconds", 0)))
    return results


def load_calendar(path):
    return SessionCalendar.load(path)
