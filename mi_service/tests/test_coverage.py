"""Independent signals, receipt-only recovery, and real CLI replay."""
from mi_service.store import connect, instant, put
from mi_service.tests.test_collect import DAY, read, root, run, sample
from mi_service.tests.test_sections import change


def coverage(root, at):
    return read(root, "coverage?asOf=" + DAY + "T" + at + "Z")


def test_partial_then_independent_oci(root):
    data = sample(DAY+"T10:00:00+09:00")
    data["sessions"][0] = dict(data["sessions"][0], marketClose=DAY+"T15:30:00+09:00")
    change(data, "GLOBAL", "events", dict(summary="", source_ids=[]))
    assert run(root, data, "--late", ok=False)["status"] == "incomplete"
    view = coverage(root, "01:00:00")
    assert view["pair"]["status"] == "incomplete"
    feeds = view["feeds"]
    assert feeds["FRED.SP500"]["lastKnown"]["value"] == 1
    assert feeds["FRED.SP500"]["expectedDay"] == "2025-12-16"
    assert feeds["FRED.UNRATE"]["release"] is None
    assert feeds["GLOBAL.events"]["lastKnown"] is None
    assert feeds["GLOBAL.overnight"]["lastKnown"]["text"] == "fixture"
    assert feeds["KR.010060.sector"]["collection"] == "no_run"
    assert feeds["INDEX.KOSPI"]["closeState"] == "not_due"
    assert coverage(root, "07:00:00")["feeds"]["INDEX.KOSPI"]["closeState"] == "closed"
    assert coverage(root, "00:59:59")["feeds"]["FRED.SP500"]["lastKnown"] is None
    data["at"] = DAY+"T10:01:00+09:00"
    flags = ("--late", "--only", "KR.010060")
    result = run(root, data, *flags)
    assert result["status"] == "source_saved" and result["requests"] == 1
    assert run(root, data, *flags)["requests"] == 0
    view = coverage(root, "01:02:00")
    assert view["pair"]["status"] == "incomplete"
    assert view["feeds"]["KR.010060.sector"]["lastKnown"]["ageSeconds"] == 60
    assert not read(root, "history?entity=KR.010060&kind=stock")["items"]
    assert not read(root, "ai-summaries")["items"]


def test_stale_close_recovery_after_completed_pair(root):
    data = sample()
    row = data["responses"]["NASDAQCOM"]["observations"][0]
    row["date"] = "2025-12-15"
    pair = run(root, data)
    before = coverage(root, "00:00:00")
    assert before["feeds"]["FRED.NASDAQCOM"]["closeState"] == "different_session"
    row.update(date="2025-12-16", value="2")
    data["at"] = DAY+"T14:59:47+09:00"
    flags = ("--late", "--only", "NASDAQCOM", "--retry")
    assert run(root, data, *flags)["requests"] == 1
    assert run(root, data, *flags)["requests"] == 0
    after = coverage(root, "06:00:00")
    assert after["pair"]["seq"] == pair["seq"]
    assert after["feeds"]["FRED.NASDAQCOM"]["closeState"] == "current"
    assert after["feeds"]["FRED.NASDAQCOM"]["lastKnown"]["value"] == 2
    assert coverage(root, "00:00:00") == before


def test_release_revision_and_candle_are_independent(root, monkeypatch):
    from mi_service import delivery, store
    monkeypatch.setattr(store, "now", lambda: delivery.now())

    def stamp(clock):
        return instant(DAY+"T"+clock+"Z")

    with connect(root, write=True) as db:
        monkeypatch.setattr(delivery, "now", lambda: stamp("01:00:00"))
        event = dict(kind="fred", entity="FRED.UNRATE", day="2025-11-01", vintage="release1",
                     announced_at=stamp("00:30:00"), body=dict(count=1, observations=[
                         dict(date="2025-11-01", realtime_start=DAY, value="4")]))
        assert delivery.deliver(db, event)["status"] == "complete"
        monkeypatch.setattr(delivery, "now", lambda: stamp("01:30:00"))
        revision = dict(kind="fred", entity="FRED.UNRATE", day="2025-11-01",
                        vintage="revision2", due_at=stamp("03:00:00"))
        assert delivery.deliver(db, revision)["status"] == "not_due"
        with db:
            for d, extra in [("2025-12-16", {}), (DAY, {"daily_finality": {"status": "provisional"}})]:
                put(db, "series", "INDEX.KOSPI", d, "ohlcv", "r1", "fixture",
                    stamp("01:00:00"), stamp("01:00:00"),
                    dict(provider="KIS", price_basis="index_reported", open=1, high=1, low=1, close=1,
                         volume=1, **extra), "1d", "partial" if extra else "complete")
    assert coverage(root, "00:45:00")["feeds"]["FRED.UNRATE"]["lastKnown"] is None
    before = coverage(root, "02:00:00")
    assert before["pair"]["status"] == "no_run"
    assert before["feeds"]["FRED.UNRATE"]["release"]["state"] == "not_due"
    assert before["feeds"]["INDEX.KOSPI"]["pendingBar"]["finality"] == "provisional"
    assert before["feeds"]["INDEX.KOSPI"]["lastKnown"]["observationDate"] == "2025-12-16"
    feed = coverage(root, "03:05:00")["feeds"]["FRED.UNRATE"]
    assert feed["release"]["state"] == "due" and feed["release"]["vintage"] == "revision2"
    assert feed["release"]["pending"]
    assert feed["lastKnown"]["publishedAt"] == stamp("00:30:00")
    assert feed["lastKnown"]["vintage"] == "release1"


def test_invalid_blocks_do_not_hide_other_feeds(root):
    data = sample()
    results = data["responses"]["GLOBAL"]["output"][0]["results"]
    results.append(dict(results[0]))
    out = run(root, data, ok=False)
    assert out["validation_stage"] == "duplicate_search_id"
    feeds = coverage(root, "00:00:00")["feeds"]
    assert feeds["GLOBAL.domestic"]["lastKnown"] is None
    assert feeds["GLOBAL.events"]["attempt"]["reason"] == "invalid_response:duplicate_search_id"
    assert feeds["FRED.NASDAQCOM"]["lastKnown"]["value"] == 1
    assert feeds["KR.010060.policy"]["collection"] == "no_run"


def test_coverage_filters_before_revision_and_limit(root, monkeypatch):
    from mi_service import store

    cut = instant(DAY + "T01:00:00Z")
    after = instant(DAY + "T01:00:00.000001Z")

    def revision(version, inserted, published):
        monkeypatch.setattr(store, "now", lambda: inserted)
        bar = dict(provider="KIS", price_basis="unadjusted", open=1, high=1, low=1,
                   close=1, volume=1, receivedAt=published)
        section = dict(id="events", summary=version, sources=[dict(publishedAt=published)])
        with connect(root, write=True) as db, db:
            for kind, entity, source, slot, payload in [
                ("series", "KR.010060", "ohlcv", "1d", bar),
                ("series", "KR.010060", "ohlcv", "1m:093000", bar),
                ("series", "FRED.SP500", "fred", "1d", dict(value=1, observedAt=published)),
                ("summary", "GLOBAL", "DAILY", "daily", dict(content=[section])),
            ]:
                put(db, kind, entity, "2025-12-16", source, version, "fixture", cut, cut, payload, slot)

    revision("first", cut, cut)
    before = coverage(root, "01:00:00")
    feeds = before["feeds"]
    assert feeds["KR.010060"]["lastKnown"]["vintage"] == "first"
    assert feeds["KR.010060"]["lastMinuteLabel"]
    assert feeds["GLOBAL.events"]["lastKnown"]["text"] == "first"
    assert feeds["FRED.SP500"]["lastKnown"]["vintage"] == "first"
    for i in range(33):
        revision(str(i), after, cut)
    revision("invalid", cut, after)
    assert coverage(root, "01:00:00") == before
    assert coverage(root, "01:00:00.000001")["feeds"]["GLOBAL.events"]["lastKnown"]["text"] == "32"


def test_receipt_is_not_observed_or_automatically_late():
    from mi_service.coverage import receipt_origin

    assert receipt_origin(DAY, instant(DAY+"T08:59:59.999999+09:00"), False) == "receipt"
    assert receipt_origin(DAY, instant(DAY+"T09:00:00+09:00"), False) == "late"
    assert receipt_origin(DAY, instant(DAY+"T14:59:47+09:00"), True) == "fixture"
