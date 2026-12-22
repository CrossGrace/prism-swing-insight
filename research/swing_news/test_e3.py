"""Synthetic E3 fixtures only. No subscription, network, account or real archive."""
from datetime import date, datetime, timedelta
from hashlib import sha256
import json
import sqlite3

import pytest

from tools import kis_titles
from research.swing_news import e3, reconstruct, store


def synthetic_calendar():
    start = date(2025, 12, 22)
    dates = [start + timedelta(days=i) for i in range(366)]
    closed = {"2026-05-25", "2026-06-03", "2026-07-17"}
    return [d.isoformat() for d in dates if d.weekday() < 5 and d.isoformat() not in closed]


def manifest(stage=2):
    tapes = {}
    for ticker in reconstruct.PRIMARY if stage == 1 else reconstruct.TARGETS:
        first, last = ("2025-12-22", "2026-07-08" if ticker == "005930" else "2026-07-10") \
            if stage == 1 else ("2026-05-13", "2026-12-22")
        dates = [d for d in synthetic_calendar() if first <= d <= last]
        tapes[ticker] = [dict(date=d, priorCompleteClose=i or None) for i, d in enumerate(dates)]
    data = dict(version="swing-e3-input-v1", stage=stage, decisionEligible=False,
                inputHash="c"*64, digest="d"*64, frozenSha=None if stage == 1 else "a"*40, tapes=tapes)
    raw = json.dumps(data).encode()
    return dict(manifest=raw, manifest_hash=sha256(raw).hexdigest())


def export(args, expected=False):
    opts = {k: args[k] for k in ("manifest", "manifest_hash", "frozen_sha", "c3")}
    return (e3.export_expected if expected else e3.export_decisions)(args["stage"], **opts)


@pytest.fixture
def case(tmp_path, monkeypatch):
    monkeypatch.setattr(store, "ROOT", tmp_path / "research")
    monkeypatch.setattr(e3, "_now", lambda: datetime(2026, 12, 24, 20, tzinfo=store.KST))
    monkeypatch.setattr(reconstruct.archive, "research_codes", lambda: ("000660",))
    monkeypatch.setattr(reconstruct, "us_sessions", lambda days: {d: "2026-08-10" for d in days})
    monkeypatch.setattr(reconstruct, "calendar", synthetic_calendar)
    sessions = [d for d in synthetic_calendar() if "2026-05-13" <= d <= "2026-08-11"]
    assert len(sessions) == 62
    days = [dict(date=d, priorCompleteClose=i or None, bars=["SECRET"], holding="SECRET")
            for i, d in enumerate(sessions)]
    sent = []

    def fake(payload, **options):
        assert options == dict(model="gpt-6-luna", effort="max", timeout=60)
        sent.append(payload)
        return dict(action="ALLOW", model=options["model"], effort=options["effort"])

    db = sqlite3.connect(":memory:")
    kis_titles.init_packets(db)
    yield dict(stage=2, approved_stage=2, frozen_sha="a"*40, limit=3, ticker="000660",
               days=days, sessions=sessions, c3=db, ready=lambda: True, ask=fake, **manifest()), sent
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
    rows = export(args)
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
    row, = export(args)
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
        row, = export(args)
        assert row["status"] == "MISSING" and row["receivedAt"] is None
        with pytest.raises(ValueError, match="STOPPED"):
            e3.run_one(**dict(args, ticker="012330"), arm="price")
        return args["ask"](*a, **kw)

    e3.run_one(**dict(args, ask=nested), arm="price")
    assert len(sent) == 1


def test_development_warmup_and_irreversible_stage(case):
    args, sent = case
    dates = synthetic_calendar()[:62]
    dev = dict(args, **manifest(1), stage=1, approved_stage=1, ticker="010060", sessions=dates, frozen_sha=None,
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
    row, = export(args)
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


def test_r3_sunday_cannot_replace_monday(case):
    args, _ = case
    args["days"][-2]["date"] = args["sessions"][-2] = "2026-08-09"
    with pytest.raises(ValueError, match="PRICE_CALENDAR"):
        e3._history(2, args["ticker"], args["days"], args["sessions"])


def test_r3_export_binding(case):
    args, sent = case
    news(args)
    for arm in e3.CAPS:
        e3.run_one(**args, arm=arm, near_entry=True)
    rows = export(args)
    expected = export(args, expected=True)
    for row, source, payload in zip(rows, expected, sent):
        assert row["inputVersion"] == "swing-blind-v2-e3-v2"
        assert row["manifestHash"] == args["manifest_hash"]
        assert row["frozenSha"] == args["frozen_sha"]
        assert row["priceHash"] == store.digest(["000660", "2026-08-11",
            args["sessions"][:-1], [d["priorCompleteClose"] for d in args["days"][1:]]])
        assert row["inputHash"] == store.digest(payload)
        assert (row["newsHash"] is None) == (row["arm"] == "price")
        assert source == {k: row[k] for k in ("ticker", "day", "arm", "inputHash", "newsHash")}


def test_subscription_required():
    from research.swing_news import e3_subscription
    assert callable(e3_subscription.run_one)


@pytest.mark.parametrize("field", [
    "day", "ticker", "priceHash", "newsHash", "inputHash", "manifestHash", "frozenSha",
    "model", "origin", "cutoff", "receivedAt", "decisionEligible",
])
def test_reject_rewritten_result(case, field):
    args, _ = case
    row = e3.run_one(**args, arm="price")
    row[field] = {"receivedAt": "2001-12-24T20:00:00+09:00", "decisionEligible": 0,
                  "day": "2026-08-12", "ticker": "009830"}.get(field, "b"*64)
    with e3._ledger() as db:
        db.execute("UPDATE e3 SET result=?", (store.canonical(row),))
    db.close()
    with pytest.raises(ValueError):
        export(args)


@pytest.mark.parametrize("field", ["prices", "news", "frozen", "manifest", "started", "reserved"])
def test_reject_rewritten_sources(case, field):
    args, _ = case
    e3.run_one(**args, arm="price")
    with e3._ledger() as db:
        db.execute(f"UPDATE e3 SET {field}=?", ("b"*64,))
    db.close()
    with pytest.raises(ValueError):
        export(args)


def test_valid_but_different_context_rejected_at_export(case):
    args, _ = case
    news(args)
    e3.run_one(**args, arm="price")
    e3.run_one(**args, arm="priceNews", holding=True)
    other = dict(args, c3=sqlite3.connect(":memory:"))
    news(other, stamp="08:32:00")
    with pytest.raises(ValueError, match="SOURCE_CHANGED"):
        export(other)
    other["c3"].close()


def test_reject_rescaled_prices_and_refrozen_source(case):
    args, sent = case
    e3.run_one(**args, arm="price")
    changed = json.loads(args["manifest"])
    for row in changed["tapes"]["000660"][1:]:
        row["priorCompleteClose"] *= 2
    raw = json.dumps(changed).encode()
    args["manifest"] = raw
    with pytest.raises(ValueError, match="MANIFEST_HASH"):
        export(args)
    args["manifest_hash"] = sha256(raw).hexdigest()
    with pytest.raises(ValueError, match="STAGE_LOCK"):
        export(args)
    with pytest.raises(ValueError, match="PRICE_MISMATCH"):
        e3.run_one(**args, arm="price")
    assert len(sent) == 1


@pytest.mark.parametrize("change", ["sunday", "weekday", "boundary", "earlier", "wrong-close"])
def test_reject_combined_tampering(case, monkeypatch, change):
    args, sent = case
    body = json.loads(args["manifest"])
    if change == "wrong-close":
        args["days"][-1]["priorCompleteClose"] += 1
    else:
        index, day = {"sunday": (-2, "2026-08-09"), "weekday": (8, "2026-05-25"),
                      "boundary": (-2, "2026-08-07"), "earlier": (-1, "2026-08-10")}[change]
        args["days"][index]["date"] = args["sessions"][index] = day
        body["tapes"]["000660"][62+index if index < 0 else index]["date"] = day
        if change == "boundary":
            # Even a compromised independent source must obey the transition.
            monkeypatch.setattr(reconstruct, "calendar", lambda: [
                d for d in synthetic_calendar() if d != "2026-08-10"])
    args["manifest"] = json.dumps(body).encode()
    args["manifest_hash"] = sha256(args["manifest"]).hexdigest()
    with pytest.raises(ValueError):
        e3.run_one(**args, arm="price")
    assert not sent


@pytest.fixture
def sub(case, monkeypatch):
    from research.swing_news import e3_subscription as adapter
    args, _ = case
    args.pop("ask")
    for name in adapter._KEYS:
        monkeypatch.delenv(name, raising=False)
    events = [dict(type="thread.started", thread_id="sample"),
              dict(type="turn.started", model=e3.MODEL, reasoning_effort=e3.EFFORT),
              dict(type="item.completed", item=dict(type="agent_message", text='{"action":"WAIT"}')),
              dict(type="turn.completed")]
    options = dict(auth=b"Logged in using ChatGPT\n", events=events, err=b"", code=0)
    calls, killed = [], []

    class FakeProcess:
        pid = 88

        def __init__(self, cmd, **kw):
            self.cmd = cmd
            self.returncode = 0
            self.kw = kw

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            pass

        def communicate(self, data, timeout):
            assert 0 < timeout <= 60
            calls.append((self.cmd, self.kw, data))
            if self.cmd[1] == "login":
                assert self.cmd[1:] == ["login", "status"] and not data and timeout <= 5
                if options.get("on_login"):
                    options["on_login"]()
                return b"", options["auth"]
            self.returncode = options["code"]
            if options.get("timeout"):
                raise adapter.subprocess.TimeoutExpired("PRIVATE", 60)
            return b"\n".join(json.dumps(row).encode() for row in events), options["err"]

    monkeypatch.setattr(adapter.subprocess, "Popen", FakeProcess)
    monkeypatch.setattr(adapter.os, "killpg", lambda pid, sig: killed.append(pid))
    return adapter.run_one, args, options, calls, killed


def test_isolated_subscription(sub, monkeypatch):
    run, args, _, calls, _ = sub
    monkeypatch.setenv("OTHER_PRIVATE", "SECRET")
    news(args)
    for arm in e3.CAPS:
        assert run(**args, arm=arm, holding=True)["action"] == "WAIT"
    rows = export(args)
    assert len(calls) == 6
    for row, (cmd, opts, data) in zip(rows, calls[1::2]):
        assert cmd[1] == "exec" and cmd[-1] == "-" and opts["start_new_session"]
        assert set(opts["env"]) == {"HOME", "LANG", "PATH", "TZ"}
        assert "SECRET" not in str((cmd, opts, data))
        assert sha256(data).hexdigest() == row["inputHash"]
        assert cmd[cmd.index("--sandbox")+1] == "read-only"
        assert set(("--ignore-user-config", "--ignore-rules", "--ephemeral", "--skip-git-repo-check",
                    "--json", "--output-schema", e3.MODEL, 'model_reasoning_effort="max"',
                    'forced_login_method="chatgpt"', 'web_search="disabled"', 'mcp_servers={}')) <= set(cmd)
        assert any("request_max_retries=0,stream_max_retries=0" in arg for arg in cmd)
        assert {cmd[i+1] for i, arg in enumerate(cmd) if arg == "--disable"} >= {
            "shell_tool", "unified_exec", "apps", "plugins", "multi_agent", "memories"}
    assert len({kw["cwd"] for _, kw, _ in calls}) == 3
    assert "000660" not in calls[-1][-1].decode()


@pytest.mark.parametrize("bad", [
    "key", "endpoint", "login", "free", "time", "quota", "wrong", "effort", "unknown",
    "search", "mcp", "extra", "malformed", "status", "diagnostic", "switch", "tools",
])
def test_subscription_failure_no_retry_or_leak(sub, bad, monkeypatch):
    run, args, options, calls, killed = sub
    events = options["events"]
    if bad in ("key", "endpoint"):
        monkeypatch.setenv("OPENAI_API_KEY" if bad == "key" else "OPENAI_BASE_URL", "PRIVATE")
    elif bad in ("login", "free"):
        options["auth"] = b"Logged in using an API key" if bad == "login" else b""
    elif bad == "time":
        options["timeout"] = True
    elif bad == "quota":
        events.insert(2, dict(type="error", message="429 PRIVATE"))
    elif bad == "wrong":
        events[1]["model"] = "other"
    elif bad == "effort":
        events[1]["reasoning_effort"] = "low"
    elif bad == "unknown":
        events[1].pop("model")
    elif bad in ("search", "mcp"):
        events.insert(2, dict(type="item.started", item=dict(type=bad)))
    elif bad == "tools":
        events.insert(2, dict(type="item.completed", item=dict(type="command_execution")))
    elif bad == "extra":
        events.insert(2, events[2])
    elif bad == "malformed":
        events[2]["item"]["text"] = '{"action":"WAIT","action":"ALLOW"}'
    elif bad == "status":
        options["code"] = 1
    elif bad == "diagnostic":
        options["err"] = b"Usage limit PRIVATE"
    else:
        options["on_login"] = lambda: monkeypatch.setattr(
            e3, "_now", lambda: datetime(2026, 12, 25, 8, 40, tzinfo=store.KST))
    with pytest.raises(RuntimeError, match="^E3_STOPPED$"):
        run(**args, arm="price")
    before = len(calls)
    assert before == (0 if bad in ("key", "endpoint") else 1 if bad in ("login", "free", "switch") else 2)
    assert killed == ([88] if bad == "time" else [])
    row, = export(args)
    assert row["status"] == "MISSING" and "PRIVATE" not in json.dumps(row)
    with pytest.raises(ValueError):
        run(**args, arm="price")
    assert len(calls) == before


def test_legacy_ledger_cannot_reset_caps_or_rebind(case):
    args, sent = case
    with e3._ledger() as db:
        db.execute("CREATE TABLE e3(stage INTEGER, result TEXT)")
    db.close()
    with pytest.raises(ValueError, match="E3_LEDGER_VERSION"):
        e3.run_one(**args, arm="price")
    with pytest.raises(ValueError, match="E3_LEDGER_VERSION"):
        export(args)
    assert not sent


def test_subscription_login_crossing_midnight_stops_before_dispatch(sub, monkeypatch):
    run, args, options, calls, _ = sub
    options["on_login"] = lambda: monkeypatch.setattr(
        e3, "_now", lambda: datetime(2026, 12, 25, 0, 0, tzinfo=store.KST))
    with pytest.raises(RuntimeError, match="E3_STOPPED"):
        run(**args, arm="price")
    assert len(calls) == 1


def test_subscription_status_cannot_override_invalid_runtime_metadata(sub):
    run, args, options, calls, _ = sub
    options["err"] = b"model: other\nreasoning effort: max\n"
    with pytest.raises(RuntimeError, match="E3_STOPPED"):
        run(**args, arm="price")
    assert len(calls) == 2


@pytest.mark.parametrize("expected", [False, True])
def test_response_cannot_change_before_first_export(case, expected):
    args, _ = case
    row = e3.run_one(**args, arm="price")
    assert row["action"] == "ALLOW"
    with e3._ledger() as db:
        db.execute("UPDATE e3 SET result=?", (store.canonical(dict(row, action="AVOID")),))
    db.close()
    with pytest.raises(ValueError, match="RESPONSE_CHANGED"):
        export(args, expected=expected)


def test_original_message_retained_without_cli_transcript(sub):
    run, args, options, _, _ = sub
    raw = '{ "action" : "WAIT" }\n'
    options["events"][2]["item"]["text"] = raw
    options["events"].insert(2, dict(type="item.completed", item=dict(type="reasoning", text="PRIVATE")))
    row = run(**args, arm="price")
    with e3._ledger() as db:
        original, digest = db.execute("SELECT raw,digest FROM e3_responses").fetchone()
        started, = db.execute("SELECT started FROM e3").fetchone()
        assert original == raw
        assert digest == store.digest([started, row, raw])
        for query in ("DELETE FROM e3_responses", "UPDATE e3_responses SET raw='changed'",
                      "INSERT OR REPLACE INTO e3_responses SELECT * FROM e3_responses"):
            with pytest.raises(sqlite3.IntegrityError, match="IMMUTABLE_RESPONSE"):
                db.execute(query)
    db.close()
    assert export(args) == [row]
    assert "raw" not in row and "PRIVATE" not in json.dumps(row)


@pytest.mark.parametrize("alter", ["raw", "digest", "missing", "downgrade", "orphan"])
def test_untrusted_receipt_or_status_blocks_export(case, alter):
    args, _ = case
    row = e3.run_one(**args, arm="price")
    with e3._ledger() as db:
        if alter == "orphan":
            db.execute("DELETE FROM e3")
        elif alter == "downgrade":
            row.update(status="MISSING", action=None)
            db.execute("UPDATE e3 SET result=?, complete=0", (store.canonical(row),))
        elif alter == "missing":
            db.execute("DROP TRIGGER frozen_response_DELETE")
            db.execute("DELETE FROM e3_responses")
        else:
            db.execute("DROP TRIGGER frozen_response_UPDATE")
            # Even a whitespace-only change must break the receipt.
            db.execute(f"UPDATE e3_responses SET {alter}={alter} || ' '")
    db.close()
    with pytest.raises(ValueError, match="RESPONSE_"):
        export(args)


def test_adapter_cannot_contradict_original(case):
    args, _ = case
    def bad(*a, **kw):
        return dict(args["ask"](*a, **kw), raw='{"action":"AVOID"}')
    with pytest.raises(RuntimeError, match="E3_STOPPED"):
        e3.run_one(**dict(args, ask=bad), arm="price")
    assert export(args)[0]["status"] == "MISSING"
    with e3._ledger() as db:
        assert not db.execute("SELECT 1 FROM e3_responses").fetchone()
    db.close()
