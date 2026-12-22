"""Synthetic E3 fixtures only. No subscription, network, account or real archive."""
from datetime import date, datetime, timedelta
import json
import sqlite3

import pytest

from tools import kis_titles
from research.swing_news import e3, reconstruct, store


@pytest.fixture
def case(tmp_path, monkeypatch):
    monkeypatch.setattr(store, "ROOT", tmp_path / "research")
    monkeypatch.setattr(e3, "_now", lambda: datetime(2026, 12, 24, 20, tzinfo=store.KST))
    monkeypatch.setattr(reconstruct.archive, "research_codes", lambda: ("000660",))
    monkeypatch.setattr(reconstruct, "us_sessions", lambda days: {d: "2026-08-10" for d in days})
    sessions = [(date(2026, 5, 13) + timedelta(days=i)).isoformat() for i in range(91)
                if (date(2026, 5, 13) + timedelta(days=i)).weekday() < 5]
    days = [dict(date=d, priorCompleteClose=100+i, bars=["SECRET"], holding="SECRET")
            for i, d in enumerate(sessions)]
    sent = []

    def fake(payload, **options):
        assert options == dict(model="gpt-6-luna", effort="max", timeout=60)
        sent.append(payload)
        return dict(action="ALLOW", model=options["model"], effort=options["effort"])

    db = sqlite3.connect(":memory:")
    kis_titles.init_packets(db)
    yield dict(stage=2, approved_stage=2, frozen_sha="a"*40, limit=3, ticker="000660",
               days=days, sessions=sessions, c3=db, ready=lambda: True, ask=fake), sent
    db.close()


def news(args, *, stamp="08:33:00", quality=True, extra=None):
    ticker, day, prior = args["ticker"], args["days"][-1]["date"], args["days"][-2]["date"]
    titles = [dict(id=f"000660-{i}", publishedAt=f"{day}T{stamp}+09:00", tagged=True, title=s)
              for i, s in enumerate(["SK 하이닉스 (000660)", "하이닉스 / SK Hynix",
                                     "한화솔루션 현대모비스 삼성전자 OCI홀딩스 에스엘"])]
    body = kis_titles.packet(ticker, day, prior, titles if quality else titles[:1], 101, (2, None))
    extra = extra or reconstruct.numbers({}, "2026-08-10", prior)
    body = kis_titles.extend_numbers(body, extra)
    kis_titles.persist(args["c3"], body, prior, extra=extra)
    return body


def test_three_arms_are_blind_and_paired(case):
    args, sent = case
    news(args)
    for arm in e3.CAPS:
        e3.run_one(**args, arm=arm, near_entry=True)
    price, market, masked = map(store.canonical, sent)
    assert all(k not in price+market+masked for k in ("near_entry", "holding", "SECRET", "quality", "nameHit"))
    assert "titles" not in price and "numbers" not in price and "000660" in price
    assert "SK 하이닉스" in market and "KIS.0001" in market
    assert all(k not in masked.lower() for k in ("000660", "하이닉스", "hynix", "한화", "현대", "삼성", "oci", "에스엘"))
    assert sent[0]["index"] == sent[1]["index"] == sent[2]["index"]
    assert sent[1]["numbers"] == sent[2]["numbers"]
    rows = e3.export_decisions(2)
    assert [r["arm"] for r in rows] == list(e3.CAPS)
    for row, payload in zip(rows, sent):
        assert row["decisionEligible"] is False and row["origin"] == "reconstructed"
        assert row["inputHash"] == store.digest(payload) and row["status"] == "OK"
        assert row["receivedAt"].startswith("2026-12-24") and row["cutoff"] == "2026-08-11T08:33:00+09:00"
    assert e3.compare(rows) == dict(paired=1, newsChanges=0, maskedPairs=1, identityChanges=0, missing=0)


@pytest.mark.parametrize("change", [
    {"approved_stage": None}, {"approved_stage": True}, {"frozen_sha": None}, {"stage": 3, "approved_stage": 3},
    {"ticker": "005850"}, {"ticker": "010060"}, {"limit": 0}, {"limit": True}, {"limit": 351},
    {"ready": lambda: False}, {"ready": lambda: 1}, {"arm": "maskedPriceNews", "holding": True},
    {"arm": "priceNews"}, {"arm": "other"},
])
def test_guard_before_dispatch(case, change):
    args, sent = case
    with pytest.raises(ValueError):
        e3.run_one(**dict(args, arm="price") | change)
    assert not sent


@pytest.mark.parametrize("bad", ["future", "duplicate", "gap", "nan", "zero", "missing", "wrong-date"])
def test_invalid_prices(case, bad):
    args, sent = case
    days = args["days"]
    if bad == "future":
        days[-1]["date"] = "2026-12-23"
    elif bad == "duplicate":
        days[-1]["date"] = days[-2]["date"]
    elif bad == "gap":
        days.pop(-4)
    elif bad == "wrong-date":
        days[-2]["date"] = "2026-08-10T08:33:00"
    else:
        days[-1]["priorCompleteClose"] = {"zero": 0, "nan": float("nan"), "missing": None}[bad]
    with pytest.raises(ValueError):
        e3.run_one(**args, arm="price")
    assert not sent


@pytest.mark.parametrize("bad", ["future", "after_summary", "flow", "index", "stale_us", "thin", "absent", "duplicate"])
def test_bad_context_cannot_send(case, bad):
    args, sent = case
    e3.run_one(**args, arm="price")
    if bad == "stale_us":
        news(args, extra=reconstruct.numbers({}, "2026-08-06", "2026-08-10"))
    elif bad != "absent":
        data = news(args, quality=bad != "thin")
        if bad == "future":
            data["titles"][0]["publishedAt"] = "2026-08-11T08:33:00.000001+09:00"
        elif bad == "after_summary":
            data["summary"] = "SECRET"
        elif bad == "duplicate":
            data["titles"][1]["title"] = data["titles"][0]["title"]
        elif bad == "flow":
            data["flows"][0]["foreign"] = "SECRET"
        elif bad == "index":
            data["numbers"][0]["value"] = "SECRET"
        data.pop("inputHash")
        data["inputHash"] = store.digest(data)
        args["c3"].execute("UPDATE packets SET payload=?", (store.canonical(data),))
    with pytest.raises(ValueError):
        e3.run_one(**args, arm="priceNews", holding=True)
    assert len(sent) == 1


def test_block_repeat_and_input_drift(case):
    args, sent = case
    news(args)
    e3.run_one(**args, arm="price")
    with pytest.raises(ValueError):
        e3.run_one(**args, arm="price")
    args["days"][-1]["priorCompleteClose"] += 1
    with pytest.raises(ValueError):
        e3.run_one(**args, arm="priceNews", holding=True)
    assert len(sent) == 1


@pytest.mark.parametrize("hour,minute", [(7, 0), (8, 40), (16, 29), (6, 59)])
def test_preopen_priority(case, monkeypatch, hour, minute):
    args, sent = case
    monkeypatch.setattr(e3, "_now", lambda: datetime(2026, 12, 24, hour, minute, tzinfo=store.KST))
    with pytest.raises(ValueError):
        e3.run_one(**args, arm="price")
    assert not sent


@pytest.mark.parametrize("failure", ["exception", "response", "model"])
def test_failure_is_durable_and_never_retried(case, failure):
    args, sent = case

    def broken(*a, **kw):
        row = args["ask"](*a, **kw)
        if failure == "exception":
            raise RuntimeError("429 private")
        if failure == "response":
            return dict(row, error="usage_limit_reached")
        return dict(row, model="wrong")

    with pytest.raises(RuntimeError, match="E3_STOPPED"):
        e3.run_one(**dict(args, ask=broken), arm="price")
    args["ticker"] = "009830"
    with pytest.raises(ValueError, match="STOPPED"):
        e3.run_one(**args, arm="price")
    row, = e3.export_decisions(2)
    assert row["status"] == "MISSING" and row["action"] is None
    assert "private" not in json.dumps(row) and len(sent) == 1


def test_caps_and_reservation(case):
    args, sent = case
    assert e3.CAPS == dict(price=350, priceNews=300, maskedPriceNews=60)
    e3.run_one(**args, arm="price")
    args["ticker"] = "009830"
    with pytest.raises(ValueError, match="LIMIT"):
        e3.run_one(**dict(args, limit=1), arm="price")
    assert len(sent) == 1


def test_boundary_reservation_spans_days_and_arms(case, monkeypatch):
    args, sent = case
    news(args)
    e3.run_one(**args, arm="price")
    db = sqlite3.connect(store.ROOT / "e3.sqlite3")
    with db:
        db.executemany("""INSERT INTO e3(stage,ticker,day,arm,reserved,complete)
                           VALUES(1,'005930',?,'price','2026-12-24',1)""",
                       [(str(i),) for i in range(248)])
    db.close()
    e3.run_one(**args, arm="priceNews", near_entry=True)
    with pytest.raises(ValueError, match="DAILY_LIMIT"):
        e3.run_one(**args, arm="maskedPriceNews", near_entry=True)
    monkeypatch.setattr(e3, "_now", lambda: datetime(2026, 12, 25, 0, 1, tzinfo=store.KST))
    e3.run_one(**args, arm="maskedPriceNews", near_entry=True)
    with pytest.raises(ValueError, match="ARM_LIMIT"):
        e3.run_one(**dict(args, ticker="009830", limit=249), arm="price")
    assert len(sent) == 3


def test_no_concurrent_dispatch(case):
    args, sent = case

    def nested(*a, **kw):
        row, = e3.export_decisions(2)
        assert row["status"] == "MISSING" and row["receivedAt"] is None
        with pytest.raises(ValueError, match="STOPPED"):
            e3.run_one(**dict(args, ticker="012330"), arm="price")
        return args["ask"](*a, **kw)

    e3.run_one(**dict(args, ask=nested), arm="price")
    assert len(sent) == 1


def test_development_warmup_and_irreversible_stage(case):
    args, sent = case
    dates = [(date(2025, 12, 22) + timedelta(days=i)).isoformat() for i in range(86)
             if (date(2025, 12, 22) + timedelta(days=i)).weekday() < 5]
    dev = dict(args, stage=1, approved_stage=1, ticker="010060", sessions=dates, frozen_sha=None,
               days=[dict(date=d, priorCompleteClose=i or None) for i, d in enumerate(dates)])
    with pytest.raises(ValueError, match="WARMUP"):
        e3.run_one(**dict(dev, days=dev["days"][:61]), arm="price")
    e3.run_one(**dev, arm="price")
    assert sent[0]["index"] == [round(100*i, 5) for i in range(1, 62)]
    with pytest.raises(ValueError, match="NOT_SELECTED"):
        e3.run_one(**dev, arm="priceNews", near_entry=True)
    e3.run_one(**args, arm="price")
    with pytest.raises(ValueError, match="STAGE_LOCK"):
        e3.run_one(**dict(dev, ticker="005930"), arm="price")
    with pytest.raises(ValueError, match="STAGE_LOCK"):
        e3.run_one(**dict(args, ticker="009830", frozen_sha="b"*40), arm="price")
    assert len(sent) == 2


def test_masking_requires_same_context(case):
    args, sent = case
    news(args)
    e3.run_one(**args, arm="price")
    with pytest.raises(ValueError, match="UNPAIRED_NEWS"):
        e3.run_one(**args, arm="maskedPriceNews", holding=True)
    e3.run_one(**args, arm="priceNews", holding=True)
    db = sqlite3.connect(":memory:")
    changed = dict(args, c3=db)
    news(changed, stamp="08:32:59")
    with pytest.raises(ValueError, match="UNPAIRED_NEWS"):
        e3.run_one(**changed, arm="maskedPriceNews", holding=True)
    db.close()
    assert len(sent) == 2


def test_compare_separates_unselected_missing_and_changed(case):
    args, _ = case
    row = e3.run_one(**args, arm="price")
    rows = [row, dict(row, arm="priceNews", action="WAIT"),
            dict(row, arm="maskedPriceNews", action="AVOID"),
            dict(row, ticker="009830"), dict(row, ticker="012330", action=None, status="MISSING")]
    assert e3.compare(rows) == dict(paired=1, newsChanges=1, maskedPairs=1, identityChanges=1, missing=1)
    with pytest.raises(ValueError, match="DUPLICATE"):
        e3.compare(rows + [row])


def test_invalid_alternate_db_cannot_be_used(case, tmp_path):
    args, sent = case
    e3.run_one(**args, arm="price")
    db = sqlite3.connect(tmp_path / "other.sqlite3")
    other = dict(args, c3=db)
    news(other)
    with pytest.raises(ValueError, match="C3_SOURCE"):
        e3.run_one(**other, arm="priceNews", near_entry=True)
    db.close()
    assert len(sent) == 1


def test_delayed_response_is_not_accepted(case, monkeypatch):
    args, _ = case

    def slow(*a, **kw):
        result = args["ask"](*a, **kw)
        monkeypatch.setattr(e3, "_now", lambda: datetime(2026, 12, 24, 20, 1, 1, tzinfo=store.KST))
        return result

    with pytest.raises(RuntimeError, match="E3_STOPPED"):
        e3.run_one(**dict(args, ask=slow), arm="price")
    row, = e3.export_decisions(2)
    assert row["status"] == "MISSING" and row["action"] is None


def test_c3_file_requires_readonly_and_accepts_approved_source(case):
    args, sent = case
    e3.run_one(**args, arm="price")
    db = sqlite3.connect(store.ROOT / "reconstructed.sqlite3")
    other = dict(args, c3=db)
    news(other)
    with pytest.raises(ValueError, match="C3_SOURCE"):
        e3.run_one(**other, arm="priceNews", near_entry=True)
    db.execute("PRAGMA query_only=ON")
    e3.run_one(**other, arm="priceNews", near_entry=True)
    db.close()
    assert len(sent) == 2


@pytest.mark.parametrize("ticker,day", [("010060", "2026-07-13"), ("005850", "2026-08-10"),
                                        ("005850", "2026-08-11"), ("005930", "2026-07-09")])
def test_development_cutoffs_never_read_sealed_prices(case, ticker, day):
    args, sent = case
    class DateOnly(dict):
        def get(self, key):
            pytest.fail("read blocked price")

    days = [DateOnly(date="2025-12-22") for _ in range(61)] + [DateOnly(date=day)]
    with pytest.raises(ValueError, match="OUTSIDE_DEVELOPMENT"):
        e3.run_one(**dict(args, ticker=ticker, days=days, stage=1, approved_stage=1, frozen_sha=None),
                   arm="price")
    assert not sent
