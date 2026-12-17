"""Only isolated databases and offline inputs. No provider transport."""
import json
import subprocess
import sys

import pytest

from mi_service.api import query
from mi_service.store import connect, now

D = "2026-01-05"
T = D + "T08:00:00+09:00"
OCI = "KR.010060"
FRED = dict(kind="fred", entity="FRED.DGS10", day=D, vintage="r1", due_at=T)
VALUE = {"count": 1, "observations": [{"date": D, "realtime_start": D, "value": "2"}]}
PAIR = dict(kind="daily_pair", entity=OCI, day=D, vintage="r1", due_at=T)
MARKET = dict(report_date=D, phase="late", captured_at=T,
              indicators=[dict(id="DGS10", source="FRED", value=2, observationDate=D)])
STOCK = dict(report_date=D, phase="late", collected_at=T, ticker="010060",
             sections=[dict(summary="fixture", sources=[dict(url="https://example.invalid/")])])


def invoke(root, item, archive=False):
    path = root.parent / "input.json"
    path.write_text(json.dumps(item))
    return subprocess.run([sys.executable, "-B", "-m", "mi_service.delivery", "--root", str(root),
                           str(path), *(["--archive"] if archive else [])],
                          text=True, capture_output=True, timeout=6)


def test_current_raw_update_does_not_produce_daily(tmp_path):
    from mi_service.providers import Job, update
    with connect(tmp_path / "db", write=True, init="fixture") as db:
        assert update(db, [Job("fred", "DGS10", D)], lambda *a, **kw: (200, json.dumps(VALUE).encode()),
                      max_requests=1, costs={"fred": 1}, budget=1) == ["complete"]
        rows = query(db, "history", dict(kind="market", entity="GLOBAL"))["items"]
        assert rows and not any(r["source"] == "DAILY" for r in rows)
        assert not query(db, "history", dict(kind="stock", entity=OCI))["items"]


def test_cli_due_states_are_not_receipts_of_data(tmp_path):
    root = tmp_path / "db"
    with connect(root, write=True, init="fixture"):
        pass
    future = "2099-12-22T06:15:00+09:00"
    for due, status in [(None, "unknown"), (future, "not_due"), (T, "missing")]:
        result = invoke(root, dict(FRED, due_at=due))
        assert result.returncode == 0, result.stderr
        assert json.loads(result.stdout)["status"] == status
    with connect(root) as db:
        assert not query(db, "chart", dict(entity=FRED["entity"]))["items"]
        results = query(db, "receipts", {})["items"]
        assert [r["delivery"]["due_state"] for r in results] == ["due", "not_due", "unknown"]
        assert all(r["delivery"]["received_at"] is None for r in results)
        assert all(r["delivery"]["kind"] == "fred" for r in results)


def test_cli_release_and_receipt_times_replay_and_revision(tmp_path):
    root = tmp_path / "db"
    with connect(root, write=True, init="fixture"):
        pass
    before = now()
    delivery = dict(FRED, announced_at=T, body=VALUE)
    for _ in range(2):
        result = invoke(root, delivery)
        assert result.returncode == 0, result.stderr
        assert json.loads(result.stdout)["status"] == "complete"
    with connect(root) as db:
        rows = query(db, "receipts", {})["items"]
        assert len(rows) == 1
        meta = rows[0]["delivery"]
        assert meta["announced_at"] == "2026-01-04T23:00:00.000000+00:00"
        assert meta["announced_at"] < before <= meta["received_at"] <= rows[0]["at"]
        params = dict(entity=FRED["entity"])
        assert not query(db, "chart", dict(params, asOf=before))["items"]
        row, = query(db, "chart", params)["items"]
        assert row["captured"] == row["available"] == meta["received_at"]
        assert row["origin"] == "fixture" and row["payload"]["realtime_start"] == D
        assert not query(db, "history", dict(entity="GLOBAL", kind="market"))["items"]
    changed = dict(delivery, body=dict(VALUE, observations=[dict(VALUE["observations"][0], value="3")]))
    assert invoke(root, changed).returncode != 0
    assert invoke(root, dict(changed, vintage="r2")).returncode == 0
    with connect(root) as db:
        assert len(query(db, "history", dict(entity=FRED["entity"], kind="series"))["items"]) == 2


def test_pair_atomic_rejects_unattributed_wrong_day_and_future(tmp_path):
    root = tmp_path / "db"
    with connect(root, write=True, init="fixture"):
        pass
    for stock in (dict(STOCK, sections=[]), dict(STOCK, ticker="010120"),
                  dict(STOCK, report_date="2026-01-06"), dict(STOCK, collected_at="2099-01-01T00:00:00Z"),
                  dict(STOCK, sections=[dict(summary="text", sources=[{}])])):
        result = invoke(root, dict(PAIR, body=[MARKET, stock]))
        assert result.returncode != 0
        with connect(root) as db:
            assert not db.execute("SELECT 1 FROM records").fetchone()
            assert query(db, "receipts", {})["items"][0]["status"] == "error"
    before = now()
    assert invoke(root, dict(PAIR, body=[MARKET, STOCK])).returncode == 0
    with connect(root) as db:
        for kind, entity in [("market", "GLOBAL"), ("stock", OCI)]:
            params = dict(entity=entity, kind=kind)
            assert not query(db, "history", dict(params, asOf=before))["items"]
            row, = query(db, "history", params)["items"]
            assert row["source"] == "DAILY" and row["origin"] == "fixture"
            assert row["captured"] < before <= row["available"] <= row["inserted"]


def test_archive_is_opt_in_and_rejects_mock_or_premarket(tmp_path):
    root = tmp_path / "db"
    with connect(root, write=True, init="archive"):
        pass
    assert invoke(root, FRED).returncode != 0
    for extra in (dict(stageMock=True), dict(provider="mock input"), dict(phase="preopen")):
        result = invoke(root, dict(PAIR, body=[MARKET, dict(STOCK, **extra)]), archive=True)
        assert result.returncode != 0
    with connect(root) as db:
        assert not db.execute("SELECT 1 FROM records").fetchone()


def test_known_calendar_boundary_and_monthly_reference(tmp_path):
    from mi_service.delivery import deliver, due_state
    from mi_service.store import instant
    at = instant("2026-12-17T08:24:48+09:00")
    release = instant("2026-12-22T06:15:00+09:00")
    assert due_state(release, None, at) == "not_due"
    assert due_state(release, None, release) == "due"
    assert due_state(None, None, at) == "unknown"
    assert due_state(None, at, at) == "due"
    with pytest.raises(ValueError):
        due_state(None, release, at)
    with connect(tmp_path / "db", write=True, init="fixture") as db:
        for symbol in ["UNRATE", "CPIAUCSL"]:
            with pytest.raises(ValueError):
                deliver(db, dict(FRED, entity="FRED." + symbol))
        assert not query(db, "receipts", {})["items"]


def test_bar_receipt_and_required_failure_remain_distinct(tmp_path):
    from mi_service.delivery import deliver
    from mi_service.store import local_day
    date = local_day(now())
    with connect(tmp_path / "db", write=True, init="fixture") as db:
        event = dict(kind="ohlcv", entity=OCI, day=date, vintage="v1", due_at=now())
        bar = dict(entity=OCI, day=date, slot="1d", provider="test", ohlcv=[2, 3, 1, 2, 0])
        assert deliver(db, dict(event, body=bar))["status"] == "complete"
        pair = dict(PAIR, day=date, due_at=now())
        assert deliver(db, pair)["status"] == "missing"
        assert deliver(db, dict(pair, due_at="2099-01-01T00:00:00Z"))["status"] == "not_due"
        view = query(db, "today", {"entity": OCI})
        assert not view["current"]
        issue, = view["issues"]
        assert issue["delivery"]["kind"] == "daily_pair" and issue["status"] == "missing"
        assert query(db, "chart", {"entity": OCI})["items"][0]["payload"]["volume"] == 0


def test_bad_second_write_rolls_back_first_and_error_is_sanitized(tmp_path):
    from mi_service.delivery import deliver
    oversized = dict(STOCK, sections=[dict(STOCK["sections"][0], summary="x"*3800)] * 10)
    with connect(tmp_path / "db", write=True, init="fixture") as db:
        assert deliver(db, dict(PAIR, body=[MARKET, oversized]))["status"] == "error"
        assert not db.execute("SELECT 1 FROM records").fetchone()
        receipt, = query(db, "receipts", {})["items"]
        assert receipt["reason"] == "invalid_delivery" and "xxxx" not in json.dumps(receipt)


def test_no_early_chart_or_existing_import_upgrade(tmp_path):
    from mi_service.delivery import deliver
    with connect(tmp_path / "db", write=True, init="fixture") as db:
        for due in [None, "2099-01-01T08:00:00+09:00"]:
            result = deliver(db, dict(FRED, due_at=due, body=VALUE))
            assert result["status"] == "error"
            assert not db.execute("SELECT 1 FROM records").fetchone()
        assert deliver(db, dict(FRED, body=dict(count=0, observations=[])))["status"] == "missing"
        assert not db.execute("SELECT 1 FROM records").fetchone()


def test_delayed_release_never_becomes_a_daily_or_live_claim(tmp_path):
    from mi_service.delivery import deliver
    with connect(tmp_path / "db", write=True, init="fixture") as db:
        future = "2099-12-22T06:15:00+09:00"
        invalid = dict(VALUE, observations=[dict(VALUE["observations"][0], publishedAt=future)])
        assert deliver(db, dict(FRED, body=invalid))["status"] == "error"
        assert not query(db, "chart", dict(entity=FRED["entity"]))["items"]
        with pytest.raises(ValueError):
            deliver(db, dict(FRED, body=VALUE, announced_at=future))
        assert deliver(db, dict(FRED, body=VALUE, announced_at=T))["status"] == "complete"
        row, = query(db, "chart", dict(entity=FRED["entity"]))["items"]
        assert row["payload"]["publishedAt"] < row["captured"]
        assert not query(db, "history", dict(entity="GLOBAL", kind="market"))["items"]


def test_receipts_after_restart_through_http_handler(tmp_path):
    from io import BytesIO
    from types import SimpleNamespace
    from mi_service.api import Handler
    root = tmp_path / "db"
    with connect(root, write=True, init="fixture"):
        pass
    assert invoke(root, dict(FRED, body=VALUE, announced_at=T)).returncode == 0

    def request(method):
        raw = f"{method} /v1/receipts?limit=1 HTTP/1.1\r\nHost: 127.0.0.1:1234\r\n\r\n"
        out = BytesIO()
        stream = SimpleNamespace(makefile=lambda *args: BytesIO(raw.encode()), sendall=out.write)
        Handler(stream, ("127.0.0.1", 1), SimpleNamespace(root=root, server_port=1234))
        headers, body = out.getvalue().split(b"\r\n\r\n", 1)
        return int(headers.split()[1]), json.loads(body)
    code, data = request("GET")
    assert code == 200 and data["pit"] is False and data["lane"] == "fixture"
    row, = data["items"]
    assert row["source"] == "delivery.v1" and row["target"] == "import"
    assert row["delivery"]["entity"] == "FRED.DGS10" and row["delivery"]["due_state"] == "due"
    assert request("POST")[0] == 405


def test_price_basis_and_nested_receipt_guard(tmp_path):
    from mi_service.delivery import deliver
    event = dict(kind="ohlcv", entity=OCI, day=D, vintage="v1", due_at=T)
    bar = dict(entity=OCI, day=D, slot="1d", provider="test", ohlcv=[2, 3, 1, 2, 0])
    with connect(tmp_path / "db", write=True, init="fixture") as db:
        for extra in [dict(priceBasis="other"), dict(receivedAt="2099-01-01T00:00:00Z")]:
            assert deliver(db, dict(event, body=dict(bar, **extra)))["status"] == "error"
        assert deliver(db, dict(event, body=dict(bar, priceBasis="raw")))["status"] == "complete"
        row, = query(db, "chart", {"entity": OCI})["items"]
        assert row["payload"]["priceBasis"] == "raw"
