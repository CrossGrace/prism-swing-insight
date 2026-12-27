from datetime import date, datetime, timedelta
from types import SimpleNamespace
from zoneinfo import ZoneInfo
import sqlite3

import pytest

from mi_service.api import query
from mi_service.kis_collector import (DAILY_TARGETS, MAX_CYCLE_REQUESTS, MINUTE_ROUTE,
                                     MINUTE_TR_ID, SAME_DAY_MINUTE_ROUTE, SAME_DAY_MINUTE_TR_ID,
                                     KisReadOnlyProvider, SessionCalendar, collect_once)
from mi_service.store import connect, decode, now

KST = ZoneInfo("Asia/Seoul")


def calendar_payload(today=None, days=370):
    today = today or datetime.now(KST).date()
    first = today - timedelta(days=days - 1)
    sessions = []
    for offset in range(days):
        day_key = (first + timedelta(days=offset)).isoformat()
        sessions.append(dict(date=day_key, sequence=offset, open="09:00", close="15:30"))
    return dict(source="KRX-test-fixture", revision="fixture-v1",
                coverage={"from": first.isoformat(), "to": today.isoformat()},
                sessions=sessions)


def started():
    """Now, but never inside the first minute of a session: no minute bar can be asked for then."""
    clock = datetime.now(KST)
    return (clock + timedelta(minutes=clock.strftime("%H:%M") == "09:00")).isoformat()


class FixtureProvider:
    def __init__(self, calendar):
        self.calendar = calendar
        self.requests = 0
        self.calls = []
        self.omit = {}
        self.revisions = {}

    def daily(self, entity, start, end):
        self.requests += 1
        self.calls.append(("daily", entity, start, end))
        rows = []
        for session in self.calendar.between(start, end):
            if session.date in self.omit.get(entity, set()):
                continue
            close = 100.0 + session.sequence / 10
            close += self.revisions.get((entity, session.date), 0.0)
            rows.append(dict(date=session.date, open=close, high=close + 1, low=close - 1,
                             close=close, volume=1000 + session.sequence,
                             price_basis="unadjusted" if entity == "KR.010060" else "index_reported"))
        return rows

    def minutes(self, entity, day_key, through, *, same_day=False):
        self.requests += 1
        self.calls.append(("minute", entity, day_key, through, same_day))
        return [dict(date=day_key, time="090000", open=101, high=102, low=100,
                     close=101, volume=12)]


def test_calendar_requires_explicit_coverage_close_and_revision():
    payload = calendar_payload(days=3)
    parsed = SessionCalendar(payload)
    day_key = payload["coverage"]["to"]
    assert parsed.session(day_key).close == "15:30"
    assert parsed.session(day_key).close_at == day_key + "T06:30:00.000000+00:00"
    assert parsed.revision == "fixture-v1"
    with pytest.raises(ValueError):
        parsed.session((date.fromisoformat(day_key) + timedelta(days=1)).isoformat())
    payload["sessions"][-1]["close"] = ""
    with pytest.raises(ValueError):
        SessionCalendar(payload)


def test_kis_adapter_uses_supported_daily_routes_and_oci_only_minutes():
    class Frame:
        def iterrows(self):
            return iter([("2026-12-16", dict(Open=10, High=12, Low=9, Close=11, Volume=20))])

    class Source:
        def __init__(self):
            self.calls = []

        def price_history(self, ticker, start, end, **kwargs):
            self.calls.append(("stock", ticker, start, end, kwargs))
            return Frame()

        def index_history(self, index, start, end, **kwargs):
            self.calls.append(("index", index, start, end, kwargs))
            return Frame()

        def _fetch(self, url, tr_id, params):
            self.calls.append(("minute", url, tr_id, params))
            return SimpleNamespace(output2=[dict(stck_bsop_date="20261216", stck_cntg_hour="090000",
                                                 stck_oprc="10", stck_hgpr="12", stck_lwpr="9",
                                                 stck_prpr="11", cntg_vol="20")])

    source = Source()
    provider = KisReadOnlyProvider(source, pause_seconds=0)
    assert provider.daily("KR.010060", "2026-12-01", "2026-12-17")[0]["price_basis"] == "unadjusted"
    assert provider.daily("INDEX.KOSPI", "2026-12-01", "2026-12-17")[0]["price_basis"] == "index_reported"
    assert provider.daily("INDEX.KOSDAQ", "2026-12-01", "2026-12-17")[0]["price_basis"] == "index_reported"
    assert [(call[0], call[1]) for call in source.calls[:3]] == [
        ("stock", "010060"), ("index", "1001"), ("index", "2001")]
    assert provider.minutes("KR.010060", "2026-12-16", "153000")[0]["time"] == "090000"
    minute_call = source.calls[-1]
    assert minute_call[1:3] == (MINUTE_ROUTE, MINUTE_TR_ID)
    assert minute_call[3]["FID_COND_MRKT_DIV_CODE"] == "J"
    assert minute_call[3]["FID_INPUT_ISCD"] == "010060"
    assert minute_call[3]["FID_FAKE_TICK_INCU_YN"] == "N"
    assert provider.requests == 1
    with pytest.raises(ValueError):
        provider.minutes("INDEX.KOSPI", "2026-12-16", "153000")


def test_same_day_minute_route_clamps_time_and_drops_recycled_or_out_of_range_rows(monkeypatch):
    import mi_service.kis_collector as collector

    day_key = "2026-12-17"
    monkeypatch.setattr(collector, "now", lambda: "2026-12-17T01:00:30+00:00")  # 10:00:30 KST

    def row(day, clock, volume):
        return dict(stck_bsop_date=day.replace("-", ""), stck_cntg_hour=clock,
                    stck_oprc="10", stck_hgpr="12", stck_lwpr="9",
                    stck_prpr="11", cntg_vol=str(volume))

    class Source:
        def __init__(self):
            self.calls = []

        def _fetch(self, url, tr_id, params):
            self.calls.append((url, tr_id, params))
            # output2[0] carries recycled prior-minute volume; 09:59 is
            # ambiguous and must be dropped. Later source dates and a row
            # after the safe cutoff must not be admitted either.
            return SimpleNamespace(output2=[
                row(day_key, "095900", 999),
                row(day_key, "095800", 12),
                row("2026-12-16", "095700", 77),
                row(day_key, "100000", 88),
                row(day_key, "095700", 13),
            ])

    source = Source()
    provider = KisReadOnlyProvider(source, pause_seconds=0)
    rows = provider.minutes("KR.010060", day_key, "095900", same_day=True)
    assert [item["time"] for item in rows] == ["095700", "095800"]
    assert [item["volume"] for item in rows] == ["13", "12"]
    assert source.calls == [(SAME_DAY_MINUTE_ROUTE, SAME_DAY_MINUTE_TR_ID, {
        "FID_COND_MRKT_DIV_CODE": "J", "FID_INPUT_ISCD": "010060",
        "FID_INPUT_HOUR_1": "095900", "FID_PW_DATA_INCU_YN": "Y",
        "FID_ETC_CLS_CODE": "",
    })]
    assert provider.requests == 1
    with pytest.raises(ValueError):
        provider.minutes("KR.010060", day_key, "100000", same_day=True)


def test_collector_atomic_append_revisions_idempotency_and_live_api_refresh(tmp_path, monkeypatch):
    calendar = SessionCalendar(calendar_payload())
    provider = FixtureProvider(calendar)
    root = tmp_path / "private-archive"
    with connect(root, init="archive", write=True):
        pass

    first = collect_once(root, calendar, provider, lookback_days=750, started_at=started())
    assert first["schemaMigration"] is False
    assert first["indicators"] == "materialized_default_on_ingest"
    assert first["indicatorMaterializationRows"] > 0
    assert first["providerRequests"] == 4
    assert first["providerRequests"] <= MAX_CYCLE_REQUESTS
    assert [call[1] for call in provider.calls if call[0] == "daily"] == list(DAILY_TARGETS)
    assert [call[1] for call in provider.calls if call[0] == "minute"] == ["KR.010060"]
    today = calendar.last
    assert first["daily"][0]["rows"] == len(calendar.sessions)
    assert all(isinstance(result["missingSessions"], list) for result in first["daily"])

    with connect(root) as db:
        total = db.execute("SELECT count(*) FROM series").fetchone()[0]
        materialized_total = db.execute("SELECT count(*) FROM indicator_materializations").fetchone()[0]
        assert materialized_total == first["indicatorMaterializationRows"]
        assert db.execute("SELECT count(*) FROM indicator_materializations WHERE day=?",
                          (today,)).fetchone()[0] == 0
        daily_today = db.execute("SELECT quality,payload FROM series WHERE entity='KR.010060' AND day=? AND slot='1d'",
                                 (today,)).fetchone()
        assert daily_today["quality"] == "partial"
        assert decode(daily_today["payload"])["daily_finality"]["status"] in ("provisional", "uncertified")
        minute = db.execute("SELECT quality,payload FROM series WHERE entity='KR.010060' AND slot LIKE '1m:%'").fetchone()
        assert minute["quality"] == "partial"
        assert decode(minute["payload"])["time_label_semantics"] == "provider_label_unverified"
        import mi_service.indicators as indicators

        def cache_only(_):
            raise AssertionError("ingest materialization should satisfy the default read")

        with monkeypatch.context() as patch:
            patch.setattr(indicators, "_macd", cache_only)
            patch.setattr(indicators, "_rsi", cache_only)
            response = query(db, "indicators", dict(
                entity="KR.010060", source="ohlcv", provider="KIS", origin="late",
                priceBasis="unadjusted", asOf=now(), **{"from": calendar.first, "to": today}))
        assert response["inputBars"] == len(calendar.sessions) - 1
        assert response["items"][0]["d"] == calendar.sessions[-2].date
        assert response["items"][0]["points"]["ma4"]["ready"]

    second = collect_once(root, calendar, provider, lookback_days=750, started_at=started())
    assert second["insertedRows"] == 0
    assert second["indicatorMaterializationRows"] == 0
    assert all(result["requestedFrom"] == calendar.sessions[-3].date for result in second["daily"])
    with connect(root) as db:
        assert db.execute("SELECT count(*) FROM series").fetchone()[0] == total
        assert db.execute("SELECT count(*) FROM indicator_materializations").fetchone()[0] == materialized_total

    revised_day = calendar.sessions[-2].date
    old_cutoff = now()
    with connect(root) as db:
        old_view = query(db, "indicators", dict(
            entity="KR.010060", source="ohlcv", provider="KIS", origin="late",
            priceBasis="unadjusted", asOf=old_cutoff,
            **{"from": revised_day, "to": revised_day}))
    provider.revisions[("KR.010060", revised_day)] = 5.0
    third = collect_once(root, calendar, provider, lookback_days=750, started_at=started())
    assert third["insertedRows"] == 1
    assert third["indicatorMaterializationRows"] > 0
    with connect(root) as db:
        rows = list(db.execute("SELECT payload FROM series WHERE entity='KR.010060' AND day=? AND slot='1d'",
                               (revised_day,)))
        assert len(rows) == 2
        assert db.execute("SELECT count(*) FROM indicator_materializations").fetchone()[0] > materialized_total
        assert query(db, "indicators", dict(
            entity="KR.010060", source="ohlcv", provider="KIS", origin="late",
            priceBasis="unadjusted", asOf=old_cutoff,
            **{"from": revised_day, "to": revised_day})) == old_view
        response = query(db, "indicators", dict(
            entity="KR.010060", source="ohlcv", provider="KIS", origin="late",
            priceBasis="unadjusted", asOf=now(), **{"from": revised_day, "to": revised_day}))
        assert response["items"][0]["raw"]["close"] == pytest.approx(
            100 + calendar.sessions[-2].sequence / 10 + 5.0)


def test_collector_gap_report_future_rows_and_failure_are_atomic(tmp_path):
    calendar = SessionCalendar(calendar_payload())
    root = tmp_path / "private-archive"
    with connect(root, init="archive", write=True):
        pass
    provider = FixtureProvider(calendar)
    gap_day = calendar.sessions[-4].date
    provider.omit["INDEX.KOSPI"] = {gap_day}
    result = collect_once(root, calendar, provider, lookback_days=10)
    assert [item["missingSessions"] for item in result["daily"]] == [[], [gap_day], []]

    bad = FixtureProvider(calendar)
    bad.omit["INDEX.KOSDAQ"] = {calendar.last}
    bad.daily = lambda entity, start, end: (_ for _ in ()).throw(RuntimeError("fixture failure")) \
        if entity == "INDEX.KOSDAQ" else FixtureProvider.daily(bad, entity, start, end)
    before = None
    with connect(root) as db:
        before = db.execute("SELECT count(*) FROM series").fetchone()[0]
    with pytest.raises(RuntimeError):
        collect_once(root, calendar, bad, lookback_days=10)
    with connect(root) as db:
        assert db.execute("SELECT count(*) FROM series").fetchone()[0] == before

    # A write-time failure after earlier rows have been inserted must roll
    # back the entire candle and derived-indicator batch.
    with connect(root, write=True) as db:
        with db:
            db.execute("""CREATE TRIGGER reject_kosdaq_fixture BEFORE INSERT ON series
                WHEN NEW.entity='INDEX.KOSDAQ'
                BEGIN SELECT RAISE(ABORT, 'fixture atomicity'); END""")
    with pytest.raises(sqlite3.IntegrityError):
        collect_once(root, calendar, FixtureProvider(calendar), lookback_days=10)
    with connect(root) as db:
        assert db.execute("SELECT count(*) FROM series").fetchone()[0] == before
    with connect(root, write=True) as db:
        with db:
            db.execute("DROP TRIGGER reject_kosdaq_fixture")

    with connect(root) as db:
        materializations_before = db.execute(
            "SELECT count(*) FROM indicator_materializations").fetchone()[0]
    revised_day = calendar.sessions[-2].date
    atomic = FixtureProvider(calendar)
    atomic.revisions[("KR.010060", revised_day)] = 9.0
    with connect(root, write=True) as db:
        with db:
            db.execute("""CREATE TRIGGER reject_indicator_fixture BEFORE INSERT
                ON indicator_materializations WHEN NEW.entity='KR.010060'
                BEGIN SELECT RAISE(ABORT, 'fixture materialization rollback'); END""")
    with pytest.raises(sqlite3.IntegrityError):
        collect_once(root, calendar, atomic, lookback_days=10)
    with connect(root) as db:
        assert db.execute("SELECT count(*) FROM series").fetchone()[0] == before
        assert db.execute("SELECT count(*) FROM indicator_materializations").fetchone()[0] == \
            materializations_before
    with connect(root, write=True) as db:
        with db:
            db.execute("DROP TRIGGER reject_indicator_fixture")

    outside = SessionCalendar(calendar_payload(today=datetime.now(KST).date() - timedelta(days=2), days=10))
    untouched = FixtureProvider(outside)
    with pytest.raises(ValueError):
        collect_once(root, outside, untouched)
    assert untouched.requests == 0


def test_first_optional_materialization_schema_is_transactional_and_stays_v1(tmp_path):
    calendar = SessionCalendar(calendar_payload(days=130))
    root = tmp_path / "archive-v1"
    with connect(root, init="archive", write=True) as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 1
        assert db.execute("SELECT 1 FROM sqlite_master WHERE name='indicator_materializations'").fetchone() is None

    with connect(root, write=True) as db:
        with db:
            db.execute("""CREATE TRIGGER reject_first_candle BEFORE INSERT ON series
                WHEN NEW.entity='KR.010060'
                BEGIN SELECT RAISE(ABORT, 'first ingest rollback'); END""")
    with pytest.raises(sqlite3.IntegrityError):
        collect_once(root, calendar, FixtureProvider(calendar), lookback_days=130,
                     collect_minutes=False)
    with connect(root) as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 1
        assert db.execute("SELECT count(*) FROM series").fetchone()[0] == 0
        assert db.execute("SELECT 1 FROM sqlite_master WHERE name='indicator_materializations'").fetchone() is None

    with connect(root, write=True) as db:
        with db:
            db.execute("DROP TRIGGER reject_first_candle")
    result = collect_once(root, calendar, FixtureProvider(calendar), lookback_days=130,
                          collect_minutes=False)
    assert result["schemaMigration"] is False
    with connect(root) as db:
        assert db.execute("PRAGMA user_version").fetchone()[0] == 1
        assert db.execute("SELECT count(*) FROM series").fetchone()[0] > 0
        assert db.execute("SELECT count(*) FROM indicator_materializations").fetchone()[0] > 0
