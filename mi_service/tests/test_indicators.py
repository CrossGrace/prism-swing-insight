import sqlite3
from datetime import date, timedelta

import pytest

from mi_service.api import query
from mi_service.providers import Job, normalize
from mi_service.store import connect, put

ENTITY = "KR.010060"
SOURCE = "ohlcv"
PROVIDER = "KIS"
ORIGIN = "fixture"
BASIS = "unadjusted"
CALENDAR = dict(calendar_source="test-calendar", calendar_revision="weekday-fixture-v1",
                calendar_quality="complete")
AS_OF = "2026-12-16T12:00:00+09:00"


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


def add_series(db, days, *, closes=None, origin=ORIGIN, source=SOURCE, basis=BASIS,
               vintage="initial", quality="complete", calendar=True):
    inserted = 0
    with db:
        for index, day_key in enumerate(days):
            close = (100.0 if closes is None else closes[index])
            payload = bar_payload(day_key, index, close, sequence=index, basis=basis)
            if not calendar:
                payload.pop("session")
            inserted += put(db, "series", ENTITY, day_key, source, vintage, origin,
                            stamp(day_key), stamp(day_key), payload, "1d", quality)
    return inserted


def params(**updates):
    value = dict(entity=ENTITY, source=SOURCE, provider=PROVIDER, origin=ORIGIN,
                 priceBasis=BASIS, asOf=AS_OF)
    value.update(updates)
    return value


def by_day(response, day_key):
    return next(item for item in response["items"] if item["d"] == day_key)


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
                put(db, "series", ENTITY, day_key, SOURCE, "initial", ORIGIN,
                    stamp(day_key), stamp(day_key), payload, "1d")
            payload = bar_payload(days[7], 7, 107, sequence=7)
            payload.pop("session")
            put(db, "series", ENTITY, days[7], SOURCE, "initial", ORIGIN,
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
        put(db, "series", ENTITY, adjusted_day, SOURCE, "adjusted-v1", ORIGIN,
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
            put(db, "series", ENTITY, days[-2], SOURCE, "late-revision", ORIGIN,
                "2026-02-02T16:00:00+09:00", "2026-02-02T16:00:00+09:00", revised, "1d")
            future_day = "2026-02-02"
            future_payload = bar_payload(future_day, 90, 9100, sequence=20)
            put(db, "series", ENTITY, future_day, SOURCE, "future-v1", ORIGIN,
                "2026-02-02T16:00:00+09:00", "2026-02-02T16:00:00+09:00", future_payload, "1d")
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
            assert put(db, normalized[0], normalized[1], day_key, "ohlcv", "initial", ORIGIN,
                       stamp(day_key), stamp(day_key), normalized[3], "1d") == 1
            assert put(db, normalized[0], normalized[1], day_key, "ohlcv", "initial", ORIGIN,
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
            put(db, normalized[0], normalized[1], day_key, SOURCE, "initial", ORIGIN,
                stamp(day_key), stamp(day_key), normalized[3], "1d")
    with connect(root) as db:
        response = query(db, "indicators", params(**{"from": day_key, "to": day_key}))
        item = by_day(response, day_key)
        assert item["raw"]["volume"] is None
        assert item["rawVolumeStatus"] == "not_reported"
        assert item["points"]["volume"]["value"] is None
        assert item["points"]["volume"]["readiness"] == "source_value_missing"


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


def test_121_needs_completed_next_session(tmp_path):
    days = weekdays("2026-01-05", 121)
    root = tmp_path / "db"
    with connect(root, init="fixture", write=True) as db:
        add_series(db, days)
    with connect(root) as db:
        for cutoff in ("T08:59:59+09:00", "T16:01:00+09:00"):
            page = query(db, "indicators", params(asOf=days[-1]+cutoff, maPeriods="5,20,61,121"))
            assert page["inputBars"] == 120 and not page["items"][0]["points"]["ma4"]["ready"]
        assert query(db, "indicators", params(maPeriods="5,20,61,121"))["items"][0]["points"]["ma4"]["ready"]
