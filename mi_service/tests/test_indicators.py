import sqlite3
from datetime import date, timedelta
from unittest.mock import patch

import pytest

from mi_service.api import query
from mi_service.providers import Job, normalize
from mi_service.store import connect, daily_bar_payload_revision, instant, now, put

ENTITY = "KR.010060"
SOURCE = "ohlcv"
PROVIDER = "KIS"
ORIGIN = "fixture"
BASIS = "unadjusted"
CALENDAR = dict(calendar_source="test-calendar", calendar_revision="weekday-fixture-v1",
                calendar_quality="complete")
AS_OF = "2026-12-16T12:00:00+09:00"
# Stable writer knowledge time for archived fixtures. `put()` normally records
# wall-clock insertion time, which would be after these tests' historical asOf.
FIXTURE_INSERTED_AT = "2026-02-01T03:00:00.000000+00:00"


def weekdays(start, count):
    result = []
    current = date.fromisoformat(start)
    while len(result) < count:
        if current.weekday() < 5:
            result.append(current.isoformat())
        current += timedelta(days=1)
    return result


def bar_payload(day, index, close, *, sequence, basis=BASIS, volume=None):
    return dict(
        open=close, high=close + 2, low=close - 2, close=close,
        volume=(index + 100 if volume is None else volume),
        provider=PROVIDER, price_basis=basis,
        session=dict(CALENDAR, sequence=sequence),
    )


def stamp(day):
    return day + "T16:00:00+09:00"


def put_fixture(db, *args, inserted_at=FIXTURE_INSERTED_AT, **kwargs):
    from mi_service import store

    with patch.object(store, "now", return_value=inserted_at):
        return put(db, *args, **kwargs)


def add_series(db, days, *, closes=None, origin=ORIGIN, source=SOURCE, basis=BASIS,
               vintage="initial", quality="complete", calendar=True):
    inserted = 0
    with db:
        for index, day_key in enumerate(days):
            close = (100.0 if closes is None else closes[index])
            payload = bar_payload(day_key, index, close, sequence=index, basis=basis)
            if not calendar:
                payload.pop("session")
            inserted += put_fixture(db, "series", ENTITY, day_key, source, vintage, origin,
                                    stamp(day_key), stamp(day_key), payload, "1d", quality)
    return inserted


def params(**updates):
    value = dict(entity=ENTITY, source=SOURCE, provider=PROVIDER, origin=ORIGIN,
                 priceBasis=BASIS, asOf=AS_OF)
    value.update(updates)
    return value


def by_day(response, day_key):
    return next(item for item in response["items"] if item["d"] == day_key)


def finality_for(close_at, session=CALENDAR, *, status="final", bar_revision="a" * 64):
    if status != "final":
        return {"status": status}
    return dict(
        contract_version="kis-daily-finality-v1", status="final", attested_by="KIS",
        attestation_ref="fixture-kis-response:finality", attestation_field="fixture.finality",
        attestation_value="final", response_revision="b" * 64,
        bar_payload_revision=bar_revision,
        exchange_session_close_at=close_at,
        exchange_calendar_source=session["calendar_source"],
        exchange_calendar_revision=session["calendar_revision"],
    )


def store_cutoff_day(root, *, day_key="2026-12-16", captured, available,
                     close_at="2026-12-16T15:30:00+09:00", status="final",
                     quality="complete", session=CALENDAR, include_finality=True,
                     include_calendar_close=True, mismatched_payload_revision=False):
    with connect(root, init="fixture", write=True) as db:
        with db:
            payload = bar_payload(day_key, 0, 100, sequence=0)
            payload["session"] = dict(session, sequence=0)
            if include_calendar_close:
                payload["session"]["exchange_session_close_at"] = session.get(
                    "exchange_session_close_at", close_at)
            if include_finality:
                revision = daily_bar_payload_revision(ENTITY, day_key, "1d", payload)
                if mismatched_payload_revision:
                    revision = "0" * 64
                payload["daily_finality"] = finality_for(
                    close_at, session, status=status, bar_revision=revision)
            put_fixture(db, "series", ENTITY, day_key, SOURCE, "initial", ORIGIN,
                        captured, available, payload, "1d", quality,
                        inserted_at=instant(available))


def read_day(root, day_key, as_of):
    with connect(root) as db:
        return query(db, "indicators", params(asOf=as_of, **{"from": day_key, "to": day_key}))


def test_known_flat_fixture_values_and_warmup(tmp_path):
    days = weekdays("2026-01-05", 120)
    root = tmp_path / "db"
    with connect(root, init="fixture", write=True) as db:
        assert add_series(db, days) == 120
    with connect(root) as db:
        assert db.execute("SELECT count(*) FROM series WHERE entity=? AND slot='1d' AND source=? AND origin=?",
                          (ENTITY, SOURCE, ORIGIN)).fetchone()[0] == 120
        assert db.execute("SELECT payload FROM series WHERE entity=? ORDER BY day LIMIT 1",
                          (ENTITY,)).fetchone()[0].find('"price_basis":"unadjusted"') >= 0
        response = query(db, "indicators", params(**{"from": days[0], "to": days[-1], "limit": 100}))
        assert response["inputBars"] == 120
        assert response["settingsStatus"] == "default_assumption_not_screenshot_confirmed"
        assert len(response["items"]) == 100
        assert response["items"][0]["d"] == days[-1]
        # The API page is descending; ask for the older days separately.
        first_page = response
        second_page = query(db, "indicators", params(**{"from": days[0], "to": days[-1],
                                                          "limit": 100, "offset": 100}))
        assert first_page["itemsNext"] == 100 and second_page["itemsNext"] is None
        flat = by_day(second_page, days[0])
        assert flat["raw"]["volume"] == 100
        assert flat["points"]["volume"]["value"] == 100
        assert flat["points"]["ma1"]["value"] is None
        assert flat["points"]["ma1"]["readiness"] == "warming_up"
        assert flat["points"]["rsi_14"]["value"] is None
        last = by_day(first_page, days[-1])
        points = last["points"]
        assert points["ma4"]["value"] == 100
        assert points["ichimoku_conversion"]["value"] == 100
        assert points["ichimoku_base"]["value"] == 100
        assert points["ichimoku_span_a"]["value"] == 100
        assert points["ichimoku_span_b"]["value"] == 100
        assert points["ichimoku_cloud_top"]["value"] == 100
        assert points["ichimoku_cloud_bottom"]["value"] == 100
        assert points["ichimoku_cloud_top"]["plot_source_date"] == days[-1]
        assert points["ichimoku_cloud_top"]["plot_date"] is None
        assert points["ichimoku_cloud_top"]["plot_status"] == "future_session_date_not_sourced"
        assert points["ichimoku_cloud_top"]["displacement_sessions"] == 26
        assert points["macd_line"]["value"] == 0
        assert points["macd_signal"]["value"] == 0
        assert points["macd_histogram"]["value"] == 0
        assert points["rsi_14"]["value"] == 50
        assert points["rsi_signal_9"]["value"] == 50
        assert all(points[name]["ready"] for name in points)
        # Reader is mode=ro/query_only and the route created no materialized rows.
        assert db.execute("SELECT count(*) FROM series").fetchone()[0] == 120
        with pytest.raises(sqlite3.OperationalError):
            db.execute("DELETE FROM series")


def test_default_materialization_exact_watermark_legacy_fallback_and_immutability(tmp_path, monkeypatch):
    from mi_service import indicators
    from mi_service.store import ensure_indicator_materializations

    days = weekdays("2026-01-05", 65)
    root = tmp_path / "materialized"
    with connect(root, init="fixture", write=True) as db:
        assert add_series(db, days) == len(days)
        assert db.execute("PRAGMA user_version").fetchone()[0] == 1
        assert not indicators.has_indicator_materializations(db)
    read_params = params(**{"from": days[-1], "to": days[-1], "limit": 1})
    with connect(root) as db:
        fallback = query(db, "indicators", read_params)

    with connect(root, write=True) as db:
        with db:
            db.execute("BEGIN IMMEDIATE")
            ensure_indicator_materializations(db)
            result = indicators.materialize_default(
                db, entity=ENTITY, origin=ORIGIN, price_basis=BASIS, cutoff=AS_OF)
        assert result == dict(inputRows=len(days), insertedRows=len(days))
        assert db.execute("PRAGMA user_version").fetchone()[0] == 1
    with connect(root) as db:
        count = db.execute("SELECT count(*) FROM indicator_materializations").fetchone()[0]
        assert count == len(days)

    def cache_must_be_used(_):
        raise AssertionError("matching default materialization should avoid indicator recompute")

    monkeypatch.setattr(indicators, "_macd", cache_must_be_used)
    with connect(root) as db:
        cached = query(db, "indicators", read_params)
    assert cached == fallback
    monkeypatch.undo()

    with connect(root) as db:
        explicit = query(db, "indicators", dict(read_params, maPeriods="5,20,61,121"))
    assert explicit["settingsStatus"] == "explicit_request"
    assert explicit["items"][0]["points"]["ma4"]["value"] is None

    # A v1 reader/writer only sees the canonical tables and unchanged records
    # view. The optional table does not alter the schema contract it validates.
    with connect(root, write=True) as db:
        with pytest.raises(sqlite3.IntegrityError):
            db.execute("UPDATE indicator_materializations SET payload='{}'")
        assert db.execute("PRAGMA user_version").fetchone()[0] == 1
        assert db.execute("SELECT count(*) FROM records WHERE kind='series'").fetchone()[0] == len(days)

        revised_day = days[-1]
        revised = bar_payload(revised_day, len(days) - 1, 103.0, sequence=len(days) - 1)
        with db:
            put(db, "series", ENTITY, revised_day, SOURCE, "v1-writer-revision", ORIGIN,
                stamp(revised_day), stamp(revised_day), revised, "1d", "complete")

    # The current read API must follow canonical rows written by a v1 writer;
    # the now-mismatched materialization is a cache miss, not a source of truth.
    with connect(root) as db:
        refreshed = query(db, "indicators", params(asOf=now(), **{
            "from": days[-1], "to": days[-1], "limit": 1}))
        assert refreshed["items"][0]["raw"]["close"] == 103.0
        assert refreshed["items"][0]["points"]["ma1"]["value"] == pytest.approx(100.6)


def test_wilder_rsi_known_nonflat_value_and_macd_seed():
    from mi_service.indicators import _ema_seeded, _rsi

    ema = _ema_seeded([1.0, 2.0, 3.0, 4.0, 5.0], 3)
    assert ema == [None, None, 2.0, 3.0, 4.0]
    closes = [float(value) for value in range(1, 16)] + [14.0]
    rsi, signal = _rsi(closes)
    assert rsi[13] is None
    assert rsi[14] == 100.0
    assert rsi[15] == pytest.approx(100.0 - 100.0 / (1.0 + 13.0))
    assert signal[15] is None
    rising, rising_signal = _rsi([float(value) for value in range(1, 24)])
    assert rising[22] == 100.0
    assert rising_signal[22] == 100.0
    assert _rsi([7.0] * 23) == ([None] * 14 + [50.0] * 9, [None] * 22 + [50.0])


def test_calendar_is_required_and_session_gaps_reset_warmup(tmp_path):
    days = weekdays("2026-01-05", 8)
    root = tmp_path / "db"
    with connect(root, init="fixture", write=True) as db:
        with db:
            for index, day_key in enumerate(days[:2] + days[3:7]):
                sequence = index if index < 2 else index + 1
                payload = bar_payload(day_key, index, 100 + index, sequence=sequence)
                put_fixture(db, "series", ENTITY, day_key, SOURCE, "initial", ORIGIN,
                            stamp(day_key), stamp(day_key), payload, "1d")
            payload = bar_payload(days[7], 7, 107, sequence=7)
            payload.pop("session")
            put_fixture(db, "series", ENTITY, days[7], SOURCE, "initial", ORIGIN,
                        stamp(days[7]), stamp(days[7]), payload, "1d")
    with connect(root) as db:
        response = query(db, "indicators", params(**{"from": days[0], "to": days[-1],
                                                        "maPeriods": "2,3,4,5"}))
        gap = by_day(response, days[3])
        assert gap["points"]["ma1"]["value"] is None
        assert gap["points"]["ma1"]["readiness"] == "warming_up"
        unverified = by_day(response, days[7])
        assert unverified["raw"]["volume"] == 107
        assert unverified["points"]["volume"]["ready"]
        assert unverified["points"]["ma1"]["value"] is None
        assert unverified["points"]["ma1"]["readiness"] == "session_calendar_unverified"
        assert response["items"][0]["config"]["ma_periods"] == [2, 3, 4, 5]
        assert response["settingsStatus"] == "explicit_request"
        with pytest.raises(ValueError):
            query(db, "indicators", params(priceBasis="index_reported"))
        with pytest.raises(ValueError):
            query(db, "indicators", params(entity="KR.005930"))


def test_exact_basis_cutoff_future_mutation_and_no_plot_date_shift(tmp_path):
    days = weekdays("2026-01-05", 20)
    root = tmp_path / "db"
    with connect(root, init="fixture", write=True) as db:
        assert add_series(db, days, closes=[100 + i for i in range(20)]) == 20
        adjusted_day = days[-1]
        adjusted = bar_payload(adjusted_day, 19, 9999, sequence=19, basis="adjusted")
        put_fixture(db, "series", ENTITY, adjusted_day, SOURCE, "adjusted-v1", ORIGIN,
                    stamp(adjusted_day), stamp(adjusted_day), adjusted, "1d")
    as_of = "2026-02-01T12:00:00+09:00"
    early_params = params(asOf=as_of, **{"from": days[0], "to": days[-1], "maPeriods": "2,3,4,5"})
    with connect(root) as db:
        before = query(db, "indicators", early_params)
        assert before["inputBars"] == 20
        assert by_day(before, days[-1])["priceBasis"] == "unadjusted"
        target = days[-1]
        assert by_day(before, target)["points"]["ma1"]["value"] == pytest.approx(118.5)

    with connect(root, write=True) as db:
        with db:
            revised = bar_payload(days[-2], 88, 9000, sequence=18)
            put_fixture(db, "series", ENTITY, days[-2], SOURCE, "late-revision", ORIGIN,
                        "2026-02-02T16:00:00+09:00", "2026-02-02T16:00:00+09:00", revised, "1d",
                        inserted_at=instant("2026-02-02T16:00:00+09:00"))
            future_day = "2026-02-02"
            future_payload = bar_payload(future_day, 90, 9100, sequence=20)
            put_fixture(db, "series", ENTITY, future_day, SOURCE, "future-v1", ORIGIN,
                        "2026-02-02T16:00:00+09:00", "2026-02-02T16:00:00+09:00", future_payload, "1d",
                        inserted_at=instant("2026-02-02T16:00:00+09:00"))
    with connect(root) as db:
        after = query(db, "indicators", early_params)
        assert after == before
        cloud = by_day(after, target)["points"]["ichimoku_span_a"]
        assert cloud["plot_source_date"] == target
        assert cloud["plot_date"] is None
        assert cloud["available_at"] <= after["asOf"]


def test_daily_normalizer_preserves_basis_and_duplicate_import_is_idempotent(tmp_path):
    day_key = "2026-01-05"
    job = Job("ohlcv", ENTITY, day_key, slot="1d")
    body = dict(entity=ENTITY, day=day_key, slot="1d", provider="KIS",
                price_basis="unadjusted", ohlcv=[100, 102, 98, 100, 1234567890123],
                session=dict(CALENDAR, sequence=0))
    normalized = normalize(job, body)
    assert normalized[0:3] == ("series", ENTITY, "1d")
    assert normalized[3]["price_basis"] == "unadjusted"
    assert normalized[3]["volume"] == 1234567890123
    with pytest.raises((KeyError, ValueError)):
        normalize(job, dict(body, price_basis="unknown"))
    root = tmp_path / "db"
    with connect(root, init="fixture", write=True) as db:
        with db:
            assert put_fixture(db, normalized[0], normalized[1], day_key, "ohlcv", "initial", ORIGIN,
                               stamp(day_key), stamp(day_key), normalized[3], "1d") == 1
            assert put_fixture(db, normalized[0], normalized[1], day_key, "ohlcv", "initial", ORIGIN,
                               stamp(day_key), stamp(day_key), normalized[3], "1d") == 0
        assert db.execute("SELECT count(*) FROM series").fetchone()[0] == 1


def test_missing_provider_volume_stays_null(tmp_path):
    day_key = "2026-01-05"
    body = dict(entity=ENTITY, day=day_key, slot="1d", provider="KIS",
                price_basis="unadjusted", ohlcv=[100, 102, 98, 100, None],
                volume_status="not_reported", session=dict(CALENDAR, sequence=0))
    normalized = normalize(Job("ohlcv", ENTITY, day_key, slot="1d"), body)
    assert normalized[3]["volume"] is None
    root = tmp_path / "db"
    with connect(root, init="fixture", write=True) as db:
        with db:
            put_fixture(db, normalized[0], normalized[1], day_key, SOURCE, "initial", ORIGIN,
                        stamp(day_key), stamp(day_key), normalized[3], "1d")
    with connect(root) as db:
        response = query(db, "indicators", params(**{"from": day_key, "to": day_key}))
        item = by_day(response, day_key)
        assert item["raw"]["volume"] is None
        assert item["rawVolumeStatus"] == "not_reported"
        assert item["points"]["volume"]["value"] is None
        assert item["points"]["volume"]["readiness"] == "source_value_missing"


def test_cutoff_day_needs_source_finality_and_verified_session_close(tmp_path):
    day_key = "2026-12-16"
    root = tmp_path / "db"
    store_cutoff_day(root, captured="2026-12-16T15:29:00+09:00",
                     available="2026-12-16T15:29:00+09:00")
    before_close = read_day(root, day_key, "2026-12-16T15:29:30+09:00")
    assert before_close["inputBars"] == 0
    assert before_close["items"] == []

    root = tmp_path / "post-close"
    store_cutoff_day(root, captured="2026-12-16T15:31:00+09:00",
                     available="2026-12-16T15:32:00+09:00")
    after_close = read_day(root, day_key, "2026-12-16T15:33:00+09:00")
    assert after_close["inputBars"] == 1
    item = by_day(after_close, day_key)
    assert item["barFinality"]["status"] == "source_attested_final"
    assert item["barFinality"]["exchange_session_close_at"] == "2026-12-16T06:30:00.000000+00:00"
    assert item["barFinality"]["calendar_session_close_at"] == item["barFinality"]["exchange_session_close_at"]
    assert item["barFinality"]["source_captured_at"] <= item["barFinality"]["available_at"]


def test_late_received_bar_waits_for_actual_availability(tmp_path):
    day_key = "2026-12-16"
    root = tmp_path / "late"
    store_cutoff_day(root, captured="2026-12-16T15:40:00+09:00",
                     available="2026-12-16T15:45:00+09:00")
    before_available = read_day(root, day_key, "2026-12-16T15:44:00+09:00")
    assert before_available["items"] == []
    after_available = read_day(root, day_key, "2026-12-16T15:46:00+09:00")
    assert by_day(after_available, day_key)["barFinality"]["available_at"] == \
        "2026-12-16T06:45:00.000000+00:00"

    root = tmp_path / "availability-before-capture"
    with pytest.raises(ValueError):
        store_cutoff_day(root, captured="2026-12-16T15:45:00+09:00",
                         available="2026-12-16T15:44:00+09:00")


def test_revision_inserted_after_past_cutoff_appears_at_exact_inserted_time(tmp_path):
    from mi_service.indicators import materialize_default
    from mi_service.store import ensure_indicator_materializations

    root = tmp_path / "inserted-cutoff"
    days = weekdays("2026-01-05", 5)
    day_key = days[-1]
    before = "2026-01-12T09:00:00+09:00"
    cutoff = "2026-01-12T09:02:00+09:00"
    inserted = "2026-01-12T09:02:00.000001+09:00"
    with connect(root, init="fixture", write=True) as db:
        db.execute("BEGIN IMMEDIATE")
        ensure_indicator_materializations(db)
        for sequence, source_day in enumerate(days):
            first = bar_payload(source_day, sequence, 100.0 + sequence, sequence=sequence)
            put_fixture(db, "series", ENTITY, source_day, SOURCE, "A", ORIGIN,
                        stamp(source_day), stamp(source_day), first, "1d", "complete",
                        inserted_at=instant(before))
        initial = materialize_default(db, entity=ENTITY, origin=ORIGIN,
                                      price_basis=BASIS, cutoff=before)
        db.commit()
    assert initial == {"inputRows": 5, "insertedRows": 5}

    request = params(asOf=cutoff, **{"from": day_key, "to": day_key, "limit": 1})
    with connect(root) as db:
        at_cutoff_before_revision = query(db, "indicators", request)
    assert at_cutoff_before_revision["items"][0]["vintage"] == "A"
    assert at_cutoff_before_revision["items"][0]["points"]["ma1"]["value"] == 102.0

    with connect(root, write=True) as db:
        db.execute("BEGIN IMMEDIATE")
        revision = bar_payload(day_key, 4, 19.0, sequence=4)
        put_fixture(db, "series", ENTITY, day_key, SOURCE, "B", ORIGIN,
                    cutoff, cutoff, revision, "1d", "complete", inserted_at=instant(inserted))
        # This call is deliberately given the earlier cutoff. It must keep
        # materializing A and must not fingerprint or consume B yet.
        repeated = materialize_default(db, entity=ENTITY, origin=ORIGIN,
                                       price_basis=BASIS, cutoff=cutoff)
        db.commit()
    assert repeated == {"inputRows": 5, "insertedRows": 0}

    with connect(root) as db:
        still_before_insert = query(db, "indicators", request)
        exactly_at_insert = query(db, "indicators", params(asOf=inserted, **{
            "from": day_key, "to": day_key, "limit": 1}))
    assert still_before_insert["items"][0]["vintage"] == "A"
    assert still_before_insert["items"][0]["points"]["ma1"]["value"] == 102.0
    assert exactly_at_insert["items"][0]["vintage"] == "B"
    assert exactly_at_insert["items"][0]["raw"]["close"] == 19.0
    assert exactly_at_insert["items"][0]["points"]["ma1"]["value"] == 85.0


def test_verified_alternate_close_and_uncertified_or_provisional_rows(tmp_path):
    day_key = "2026-12-16"
    special_calendar = dict(calendar_source="XKRX", calendar_revision="special-close-fixture-v1",
                            calendar_quality="complete")
    root = tmp_path / "special-close"
    special_calendar["exchange_session_close_at"] = "2026-12-16T13:00:00+09:00"
    store_cutoff_day(root, captured="2026-12-16T13:01:00+09:00",
                     available="2026-12-16T13:02:00+09:00",
                     close_at="2026-12-16T13:00:00+09:00", session=special_calendar)
    special = read_day(root, day_key, "2026-12-16T13:03:00+09:00")
    assert by_day(special, day_key)["barFinality"]["exchange_session_close_at"] == \
        "2026-12-16T04:00:00.000000+00:00"

    root = tmp_path / "calendar-close-mismatch"
    mismatch_calendar = dict(CALENDAR, exchange_session_close_at="2026-12-16T15:29:00+09:00")
    store_cutoff_day(root, captured="2026-12-16T15:35:00+09:00",
                     available="2026-12-16T15:36:00+09:00", session=mismatch_calendar)
    assert read_day(root, day_key, "2026-12-16T15:37:00+09:00")["items"] == []

    root = tmp_path / "missing-calendar-close"
    store_cutoff_day(root, captured="2026-12-16T15:35:00+09:00",
                     available="2026-12-16T15:36:00+09:00", include_calendar_close=False)
    assert read_day(root, day_key, "2026-12-16T15:37:00+09:00")["items"] == []

    root = tmp_path / "payload-revision-mismatch"
    store_cutoff_day(root, captured="2026-12-16T15:35:00+09:00",
                     available="2026-12-16T15:36:00+09:00",
                     mismatched_payload_revision=True)
    assert read_day(root, day_key, "2026-12-16T15:37:00+09:00")["items"] == []

    for name, status, include_finality, quality in (
            ("no-attestation", "final", False, "complete"),
            ("provisional", "provisional", True, "complete"),
            ("uncertified", "uncertified", True, "complete"),
            ("partial-final", "final", True, "partial")):
        root = tmp_path / name
        store_cutoff_day(root, captured="2026-12-16T15:35:00+09:00",
                         available="2026-12-16T15:36:00+09:00", status=status,
                         include_finality=include_finality, quality=quality)
        assert read_day(root, day_key, "2026-12-16T15:37:00+09:00")["items"] == []


def test_csat_2026_close_uses_local_krx_calendar_and_actual_availability(tmp_path):
    day_key = "2026-11-19"
    csat_calendar = dict(
        calendar_source="KRX-KIND-11637-CSAT-20261105000216",
        calendar_revision="KRX-KOSPI-20260911-20261216-v1",
        calendar_quality="complete",
        exchange_session_close_at="2026-11-19T16:30:00+09:00",
    )
    root = tmp_path / "csat"
    store_cutoff_day(root, day_key=day_key, close_at=csat_calendar["exchange_session_close_at"],
                     captured="2026-11-19T16:31:00+09:00",
                     available="2026-11-19T16:33:00+09:00", session=csat_calendar)
    assert read_day(root, day_key, "2026-11-19T16:29:00+09:00")["items"] == []
    assert read_day(root, day_key, "2026-11-19T16:32:00+09:00")["items"] == []
    result = read_day(root, day_key, "2026-11-19T16:34:00+09:00")
    assert by_day(result, day_key)["barFinality"]["exchange_session_close_at"] == \
        "2026-11-19T07:30:00.000000+00:00"


def test_past_date_keeps_availability_cutoff_and_custom_ma_61_121(tmp_path):
    root = tmp_path / "past"
    day_key = "2026-12-16"
    store_cutoff_day(root, captured="2026-12-16T15:35:00+09:00",
                     available="2026-12-16T15:36:00+09:00", include_finality=False)
    past = read_day(root, day_key, "2026-12-17T09:00:00+09:00")
    assert by_day(past, day_key)["d"] == day_key
    too_early = read_day(root, day_key, "2026-12-16T15:35:30+09:00")
    assert too_early["items"] == []

    days = weekdays("2026-01-05", 125)
    root = tmp_path / "ma-periods"
    with connect(root, init="fixture", write=True) as db:
        assert add_series(db, days) == len(days)
    with connect(root) as db:
        response = query(db, "indicators", params(**{"from": days[0], "to": days[-1],
                                                        "limit": 100, "maPeriods": "61,121,5,20"}))
    row61 = by_day(response, days[60])
    row121 = by_day(response, days[120])
    assert row61["points"]["ma1"]["value"] == 100
    assert row61["points"]["ma2"]["value"] is None
    assert row121["points"]["ma2"]["value"] == 100


def test_cutoff_day_uncertified_bar_does_not_become_historical_input_after_midnight(tmp_path):
    root = tmp_path / "uncertified-rollover"
    day_key = "2026-12-16"
    store_cutoff_day(root, day_key=day_key, captured="2026-12-16T15:35:00+09:00",
                     available="2026-12-16T15:36:00+09:00", status="uncertified")
    same_day = read_day(root, day_key, "2026-12-16T15:37:00+09:00")
    next_day = read_day(root, day_key, "2026-12-17T09:00:00+09:00")
    assert same_day["items"] == []
    assert next_day["items"] == []


def test_normalizer_never_infers_daily_finality():
    day_key = "2026-12-16"
    base = dict(entity=ENTITY, day=day_key, slot="1d", provider="KIS",
                price_basis="unadjusted", ohlcv=[100, 102, 98, 100, 10],
                session=dict(CALENDAR, sequence=0,
                             exchange_session_close_at="2026-12-16T15:30:00+09:00"))
    plain = normalize(Job("ohlcv", ENTITY, day_key, slot="1d"), base)[3]
    assert "daily_finality" not in plain
    payload_revision = daily_bar_payload_revision(ENTITY, day_key, "1d", plain)
    final = normalize(Job("ohlcv", ENTITY, day_key, slot="1d"),
                      dict(base, daily_finality=finality_for(
                          "2026-12-16T15:30:00+09:00", bar_revision=payload_revision)))[3]
    assert final["daily_finality"]["status"] == "final"
    assert final["daily_finality"]["attestation_field"] == "fixture.finality"
    with pytest.raises(ValueError):
        normalize(Job("ohlcv", ENTITY, day_key, slot="1d"),
                  dict(base, daily_finality={"status": "final", "attested_by": "KIS"}))


def test_real_cli_loopback_indicators(tmp_path):
    import json
    import subprocess
    import sys
    from http.client import HTTPConnection

    days = weekdays("2026-01-05", 60)
    root = tmp_path / "db"
    with connect(root, init="fixture", write=True) as db:
        add_series(db, days, closes=[100 + i for i in range(60)])
    process = subprocess.Popen([sys.executable, "-m", "mi_service", "--root", str(root),
                                "serve", "--port", "0"], stdout=subprocess.PIPE, text=True)
    try:
        port = json.loads(process.stdout.readline())["port"]
        client = HTTPConnection("127.0.0.1", port, timeout=3)
        try:
            query_string = ("entity=KR.010060&source=ohlcv&provider=KIS&origin=fixture&"
                            "priceBasis=unadjusted&from=" + days[0] + "&to=" + days[-1] +
                            "&asOf=" + "2026-12-16T12%3A00%3A00%2B09%3A00&limit=1")
            client.request("GET", "/v1/indicators?" + query_string)
            response = client.getresponse()
            payload = json.loads(response.read())
            assert response.status == 200
            assert payload["items"][0]["d"] == days[-1]
            assert payload["items"][0]["points"]["ma1"]["ready"]
            assert payload["items"][0]["provider"] == "KIS"
        finally:
            client.close()
    finally:
        if process.poll() is None:
            process.kill()
            process.wait(timeout=4)
        process.stdout.close()


def test_http_handler_indicators_without_socket(tmp_path):
    import json
    from io import BytesIO
    from types import SimpleNamespace
    from mi_service.api import Handler

    days = weekdays("2026-01-05", 30)
    root = tmp_path / "db"
    with connect(root, init="fixture", write=True) as db:
        add_series(db, days, closes=[100 + i for i in range(30)])

    query_string = ("entity=KR.010060&source=ohlcv&provider=KIS&origin=fixture&"
                    "priceBasis=unadjusted&from=" + days[0] + "&to=" + days[-1] +
                    "&asOf=2026-12-16T12%3A00%3A00%2B09%3A00&limit=1")
    raw = f"GET /v1/indicators?{query_string} HTTP/1.1\r\nHost: 127.0.0.1:1234\r\n\r\n"
    output = BytesIO()
    stream = SimpleNamespace(makefile=lambda *args: BytesIO(raw.encode()), sendall=output.write)
    Handler(stream, ("127.0.0.1", 1), SimpleNamespace(root=root, server_port=1234))
    head, body = output.getvalue().split(b"\r\n\r\n")
    assert int(head.split()[1]) == 200
    response = json.loads(body)
    assert response["items"][0]["d"] == days[-1]
    assert response["items"][0]["points"]["ma1"]["ready"]
