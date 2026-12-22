"""Exercise the complete spot-index collector with in-memory HTTPS responses."""
import json
from datetime import date, datetime, timedelta
from io import BytesIO
from types import SimpleNamespace
from urllib.error import HTTPError
from urllib.parse import parse_qs, urlsplit

import pytest

from swing_insight.kis_minutes import BASE_URL, KISMinuteClient, TOKEN_PATH
from tools import swing_index_sources as indices


@pytest.mark.parametrize(("instant", "expected"), [
    ("2026-12-21T21:14:59Z", "2026-12-18"),
    ("2026-12-21T21:15:00Z", "2026-12-21"),
    ("2026-06-17T20:14:59Z", "2026-06-16"),
    ("2026-06-17T20:15:00Z", "2026-06-17"),
    ("2026-06-18T15:45:00Z", "2026-06-17"),
    ("2026-06-21T21:20:00Z", "2026-06-19"),
])
def test_completed_session_window(instant, expected):
    start, end = indices._window(datetime.fromisoformat(instant.replace("Z", "+00:00")))
    assert end.isoformat() == expected
    assert end - start == timedelta(days=59)


def quote(symbol, *prices):
    return dict(rt_cd="0", output1=dict(stck_shrn_iscd=symbol),
                output2=[dict(stck_bsop_date=day, ovrs_nmix_prpr=price) for day, price in prices])


HEADER = b"DATE,OPEN,HIGH,LOW,CLOSE\n"
DAY = "2026-12-21"
AT = "2026-12-21T23:05:02Z"


@pytest.fixture
def feed(monkeypatch):
    monkeypatch.setattr(indices, "_window", lambda now: (date(2026, 10, 23), date.fromisoformat(DAY)))
    monkeypatch.setattr(indices.fred, "stamp", lambda: AT)
    bodies = dict(token={"access_token": "dummy-token"},
                  SPX=quote("SPX", ("20261221", "7000.12")),
                  COMP=quote("COMP", ("20261218", "22000.50")),
                  VIX=quote("VIX", ("20261221", "17.00"), ("20261201", "18.21")),
                  CBOE=HEADER + b"12/01/2026,17,19,16,18.11\n")
    for key in ["SP500", "NASDAQCOM", "VIXCLS"]:
        bodies[key] = (f"observation_date,{key}\n2026-12-01,18.99\n2026-12-17,20\n"
                       "2026-12-18,21\n2026-12-21,22\n").encode()
    clock = [0.0]
    calls = []

    def factory():
        return KISMinuteClient(app_key="test", app_secret="secret", access_token="",
                               clock=lambda: clock[0], sleeper=lambda delay: clock.__setitem__(0, clock[0] + delay))

    def opener(handler):
        assert handler.redirect_request(None) is None

        def read(request, timeout):
            assert 0 < timeout <= 8
            if isinstance(request, str):
                if request == indices.CBOE:
                    key = "CBOE"
                else:
                    assert request.startswith("https://fred.stlouisfed.org/graph/fredgraph.csv?")
                    query = parse_qs(urlsplit(request).query)
                    assert query["cosd"] == ["2026-10-23"] and query["coed"] == [DAY]
                    key = query["id"][0]
            else:
                if request.full_url == BASE_URL + TOKEN_PATH:
                    assert request.get_method() == "POST"
                    key = "token"
                else:
                    assert request.get_method() == "GET"
                    assert request.full_url.startswith(BASE_URL + indices.KIS_PATH + "?")
                    assert request.get_header("Tr_id") == "FHKST03030100"
                    assert request.get_header("Authorization") == "Bearer dummy-token"
                    query = parse_qs(urlsplit(request.full_url).query)
                    key = query.pop("FID_INPUT_ISCD")[0]
                    assert query == dict(FID_COND_MRKT_DIV_CODE=["N"], FID_PERIOD_DIV_CODE=["D"],
                                         FID_INPUT_DATE_1=["20261023"], FID_INPUT_DATE_2=["20261221"])
                calls.append((key, clock[0]))
            raw = bodies[key]
            if isinstance(raw, Exception):
                raise raw
            if isinstance(raw, dict):
                raw = json.dumps(raw).encode()
            response = BytesIO(raw)
            response.status = 200
            response.headers = {"Content-Length": str(len(raw))}
            return response

        return SimpleNamespace(open=read)

    monkeypatch.setattr(indices, "build_opener", opener)
    monkeypatch.setattr(indices, "minute_client", factory)
    return bodies, calls


def test_per_day_priority_and_spacing(feed):
    _, calls = feed
    values = indices.fetch()
    assert set(values) == {"SP500", "NASDAQCOM", "VIXCLS"}
    assert values["SP500"][0] == dict(date=DAY, value=7000.12, source="KIS", received=AT)
    assert [v["source"] for v in values["NASDAQCOM"]] == ["FRED", "KIS", "FRED", "FRED"]
    assert [(v["date"], v["value"], v["source"]) for v in values["VIXCLS"]] == [
        (DAY, 17.0, "KIS"), ("2026-12-18", 21.0, "FRED"),
        ("2026-12-17", 20.0, "FRED"), ("2026-12-01", 18.11, "CBOE")]
    assert [k for k, _ in calls] == ["token", "SPX", "COMP", "VIX"]
    assert [at for _, at in calls] == pytest.approx([0, 1.1, 2.2, 3.3])


def test_cboe_current_skips_vix_and_future_row(feed):
    bodies, calls = feed
    bodies["CBOE"] += b"12/21/2026,16,18,15,17.10\n12/22/2026,17,18,16,17.22\n"
    assert indices.fetch()["VIXCLS"][0] == dict(date=DAY, value=17.1, source="CBOE", received=AT)
    assert [k for k, _ in calls] == ["token", "SPX", "COMP"]


@pytest.mark.parametrize("bad", [
    quote("COMP", ("20261221", "21")), quote("SPX", ("20261221", "NaN")),
    quote("SPX", ("20261221", "0")), quote("SPX", ("20261221", "")),
    quote("SPX", ("20261221", "22"), ("20261221", "23")),
    quote("SPX", ("20261222", "25")), quote("SPX", ("20261219", "26")),
    dict(rt_cd="1"), b'{"rt_cd":"1","rt_cd":"0"}', TimeoutError("secret"),
])
def test_kis_rejection_isolated(feed, bad, capsys):
    bodies, _ = feed
    bodies["SPX"] = bad
    values = indices.fetch()
    assert values["SP500"][0]["source"] == "FRED"
    assert values["NASDAQCOM"][1]["source"] == "KIS"
    assert capsys.readouterr() == ("", "")


@pytest.mark.parametrize("bad", [
    b"wrong\n", HEADER + b"12/21/2026,1,3,1,inf\n",
    HEADER + b"12/21/2026,1,3,1,2\n12/21/2026,1,3,1,3\n",
    HEADER + b"12/21/2026,1,3\n", TimeoutError(),
])
def test_public_failures_isolated(feed, bad):
    bodies, _ = feed
    bodies["CBOE"] = bad
    bodies["SP500"] = b"observation_date,COMP\n2026-12-21,100\n"
    bodies["SPX"] = OSError()
    values = indices.fetch()
    assert values["VIXCLS"][0]["source"] == "KIS"
    assert values["SP500"] == []


def test_token_failure_without_retries_and_no_sources(feed):
    bodies, calls = feed
    bodies["token"] = TimeoutError()
    assert indices.fetch()["SP500"][0]["source"] == "FRED"
    assert calls == [("token", 0)]
    for key in bodies:
        bodies[key] = OSError()
    assert indices.fetch() == {"VIXCLS": [], "SP500": [], "NASDAQCOM": []}


@pytest.mark.parametrize(("status", "size", "limit"), [(200, 8, 12), (200, 3, 2), (302, 3, 12)])
def test_truncated_oversized_and_redirected_responses(monkeypatch, status, size, limit):
    response = BytesIO(b"abc")
    response.status = status
    response.headers = {"Content-Length": str(size)}
    monkeypatch.setattr(indices, "build_opener", lambda handler: SimpleNamespace(open=lambda *a, **k: response))
    with pytest.raises(ValueError):
        indices._read(indices.CBOE, limit)


def test_direct_cboe_endpoint_and_rate_limit(feed):
    assert indices.CBOE == "https://cdn-api.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv"
    bodies, calls = feed
    limited = BytesIO(b"rate limit")
    bodies["SPX"] = HTTPError("dummy", 429, "limited", {}, limited)
    result = indices.fetch()
    assert limited.closed
    assert [key for key, _ in calls].count("SPX") == 1
    assert result["SP500"][0]["source"] == "FRED"
    assert result["NASDAQCOM"][1]["source"] == "KIS"
