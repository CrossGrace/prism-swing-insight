"""Only in-process ASGI and fabricated dashboard values. No KIS or web access."""
import asyncio
from datetime import datetime, timedelta, timezone
import json

import pytest

pytest.importorskip("mcp.server.fastmcp")
import httpx
from tools.status_mcp import server, check
from tools.quick_access.gateway import Gateway

READ, MONITOR, WEB = (c * 48 for c in "rmw")
HOST = "example.trycloudflare.com"
NOW = datetime(2026, 12, 24, 10, 0, 0, tzinfo=timezone(timedelta(hours=9)))


def saved():
    at = (NOW-timedelta(seconds=20)).isoformat()
    return {"at": at, "stale": False, "session": True,
            "calendar": {"day": "2026-12-24", "previous": "2026-12-23", "open": "09:00", "close": "15:30"},
            "oci": {"collect": "COLLECTED", "decision": "PAPER_READY", "verify": "VERIFIED",
                    "final": "PAPER_CHECKED", "records": ["PRIVATE"]},
            "system": {"at": at, "state": "ok", "groups": [{"label": "PRIVATE"}],
                       "evening": {"day": "2026-12-23", "development": "CONTINUE_CAPTURE",
                                   "forward": "CONTINUE_CAPTURE", "extra": "PRIVATE"},
                       "oci": {"monitor": {"buyBlocks": [], "limitHit": "NONE", "held": False},
                               "executor": {"at": at, "mode": "DRY_RUN", "state": "ok", "balance": 99988776},
                               "ledger": {"unresolved": False, "orders": ["PRIVATE"]}}},
            "secret": "PRIVATE", "positions": [{"qty": 99988776}]}


def test_monitor_uses_only_allowlisted_current_health():
    d = saved()
    project = lambda: server.monitor_summary(d, NOW)
    clean = project()
    assert clean["status"] == "OK" and clean["ageSeconds"] == 20
    assert clean["held"] is False and clean["unresolved"] is False
    assert clean["preopen"]["decision"] == "PAPER_READY"
    assert clean["evening"]["development"] == "CONTINUE_CAPTURE"
    d["system"]["oci"]["monitor"].update(buyBlocks=["DAY_LOSS"], limitHit="DAY", held=True)
    d["system"]["oci"]["ledger"]["unresolved"] = True
    alarm = project()
    assert alarm["status"] == "PROBLEM" and alarm["limitHit"] == "DAY" and alarm["held"] is True
    assert alarm["buyBlocks"] == ["DAY_LOSS"] and alarm["unresolved"] is True
    d["system"]["oci"]["monitor"].update(buyBlocks=["REBASED"])
    assert project()["buyBlocks"] == ["REBASED"]
    d["system"]["oci"]["monitor"].update(buyBlocks=["PRIVATE"], limitHit="PRIVATE", held=1)
    d["system"]["oci"]["ledger"]["unresolved"] = 0
    d["system"]["evening"]["forward"] = "PRIVATE"
    d["oci"]["decision"] = "PRIVATE"
    bad = project()
    assert bad["status"] != "OK"
    assert all(bad[k] is None for k in ("held", "unresolved", "buyBlocks", "limitHit"))
    assert not any(word in json.dumps([clean, alarm, bad]) for word in ["PRIVATE", "99988776", "balance", "qty"])
    d = saved()
    d["system"]["evening"]["serviceFailed"] = True
    assert project()["status"] == "PROBLEM"
    d = saved()
    d["system"]["oci"]["executor"]["at"] = (NOW-timedelta(seconds=181)).isoformat()
    assert project()["held"] is None and project()["status"] != "OK"
    d = saved()
    d["at"] = d["system"]["at"] = (NOW-timedelta(seconds=421)).isoformat()
    assert project()["status"] == "STALE" and project()["held"] is None
    d["at"] = d["system"]["at"] = (NOW+timedelta(seconds=1)).isoformat()
    assert project()["status"] == "MISSING"
    for raw in [None, "PRIVATE", {"system": []}, {"at": "PRIVATE", "system": {"at": "PRIVATE"}}]:
        assert server.monitor_summary(raw, NOW)["status"] == "MISSING"


@pytest.mark.parametrize("field,invalid", [
    ("decision", "WAIT"), ("decision", "RUNNING"), ("decision", "CLOSED"),
    ("decision", "VERIFIED"), ("collect", "RUNNING"), ("verify", "PRICE_ONLY"),
    ("final", "PAPER_READY"),
])
def test_monitor_needs_complete_preopen_checks(field, invalid):
    data = saved()
    data["oci"]["decision"] = "ALREADY_SAVED"
    assert server.monitor_summary(data, NOW)["status"] == "OK"
    data["oci"][field] = invalid
    assert server.monitor_summary(data, NOW)["status"] != "OK"


def test_monitor_needs_current_calendar_and_previous_session():
    data = saved()
    data["system"]["evening"]["day"] = "2025-12-23"
    assert server.monitor_summary(data, NOW)["status"] != "OK"
    data["system"]["evening"]["day"] = "2026-12-21"
    data["calendar"]["previous"] = "2026-12-21"
    assert server.monitor_summary(data, NOW)["status"] == "OK"
    data["calendar"]["day"] = "2026-12-23"
    assert server.monitor_summary(data, NOW)["status"] != "OK"
    data.pop("calendar")
    assert server.monitor_summary(data, NOW)["status"] != "OK"


def test_monitor_auth_and_failure(monkeypatch):
    async def unavailable(*args, **kwargs):
        assert args == ("health",)
        raise httpx.ReadTimeout("PRIVATE")
    monkeypatch.setattr(server, "read", unavailable)
    with pytest.raises(ValueError):
        server.application(READ, READ)
    with pytest.raises(ValueError):
        Gateway(HOST, WEB, READ, None, WEB)
    asyncio.run(exercise(monkeypatch))


async def exercise(monkeypatch):
    endpoint = server.application(READ, MONITOR)
    base = "https://127.0.0.1:18796"
    headers = {"Accept": "application/json, text/event-stream", "Authorization": "Bearer "+MONITOR}
    remote = {"X-Forwarded-Proto": "https", "CF-Connecting-IP": "192.0.2.1"}
    listing = {"jsonrpc": "2.0", "method": "tools/list", "id": 1}
    call = {**listing, "method": "tools/call", "params": {"name": "monitor", "arguments": {}}}
    async with endpoint.router.lifespan_context(endpoint), httpx.AsyncClient(
            transport=httpx.ASGITransport(endpoint), base_url=base) as origin:
        gateway = Gateway(HOST, WEB, READ, origin, MONITOR)
        async with httpx.AsyncClient(transport=httpx.ASGITransport(gateway), base_url="https://"+HOST,
                                     headers=remote) as public:
            for c in (origin, public):
                assert (await c.post("/mcp", json=listing)).status_code == 401
                assert (await c.post("/mcp", headers=[*headers.items(), ("Authorization", "Bearer "+READ)],
                                     json=listing)).status_code == 401
                assert (await c.post("/mcp", headers={**headers,"Origin":"https://example.org"},
                                     json=listing)).status_code == 403
                assert (await c.post("/mcp", headers=headers, json=[call,call])).status_code == 403
                assert (await c.post("/mcp", headers=headers, json={**call,"params":{
                    "name":"monitor","arguments":{"section":"account"}}})).status_code == 403
                for name in ("real_account","health","snapshot","watchlist","restart","approve","buy"):
                    blocked = {**call, "params": {"name": name}}
                    assert (await c.post("/mcp", headers=headers, json=blocked)).status_code == 403
                for raw in ['{"jsonrpc":"2.0","method":"tools/list","method":"tools/list"}', " "*16385]:
                    response = await c.post("/mcp",headers={**headers,"content-type":"application/json"},content=raw)
                    assert response.status_code in (400, 413)
                full = {**headers, "Authorization": "Bearer "+READ}
                a,b = await asyncio.gather(c.post("/mcp",headers=headers,json=listing),
                                           c.post("/mcp",headers=full,json=listing))
                assert [t["name"] for t in a.json()["result"]["tools"]] == ["monitor"]
                assert {t["name"] for t in b.json()["result"]["tools"]} == {"health","watchlist","snapshot","symbol_days","real_account"}
                response = await c.post("/mcp", headers=headers, json=call)
                assert response.json()["result"]["structuredContent"]["status"] == "MISSING"
                assert "PRIVATE" not in response.text
            assert (await public.get("/api/gui/v1/health",headers=headers)).status_code == 401
            # SDK initialization and calls must also work through the gateway, with no role bleed.
            async def dashboard(endpoint):
                if endpoint == "watchlist":
                    return {"data": {"items": []}}
                assert endpoint == "health"
                return {"data": saved()}

            class FixedClock(datetime):
                @classmethod
                def now(cls, tz):
                    return NOW.astimezone(tz)

            monkeypatch.setattr(server, "datetime", FixedClock)
            monkeypatch.setattr(server, "read", dashboard)
            assert await check.probe(public, "https://"+HOST+"/mcp", MONITOR, True)
            del public.headers["Authorization"]
            assert await check.probe(public, "https://"+HOST+"/mcp", READ, False)

def test_monitor_unavailable(monkeypatch):
    def absent():
        raise FileNotFoundError

    monkeypatch.setattr(server, "private_token", lambda _: absent())
    assert server.monitor_token() is None
    monkeypatch.setattr(check, "access_token", lambda: pytest.fail("legacy fallback"))
    assert asyncio.run(check.check(monitor_only=True)) is False

    async def offline():
        def down(request):
            raise httpx.ConnectError("offline")

        async with httpx.AsyncClient(transport=httpx.MockTransport(down)) as client:
            with pytest.raises(httpx.ConnectError):
                await check.probe(client, "https://"+HOST+"/mcp", MONITOR, True)

    asyncio.run(offline())
