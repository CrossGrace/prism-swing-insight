"""Synthetic Serve, tunnel and upstream. No user configuration or account access."""
import asyncio
import json
import secrets

import pytest

pytest.importorskip("mcp.server.fastmcp")
import httpx
from tools.quick_access import gateway, run, tailscale_web as ts

HOST = "device.tail123.ts.net"
LOGIN = "owner@example.invalid"
IP = "100.80.70.60"
CF = "example.trycloudflare.com"
ORIGIN = "https://"+HOST
WEB, READ, MON = [secrets.token_urlsafe(32) for _ in range(3)]
HEADERS = {"X-Forwarded-Proto":"https", "X-Forwarded-Host":HOST, "X-Forwarded-For":IP,
           "Tailscale-User-Login":LOGIN}


def test_identity_pinned_to_local_node():
    status = {"Self":{"Online":True, "DNSName":HOST+".", "UserID":5, "TailscaleIPs":[IP]},
              "User":{"5":{"LoginName":LOGIN}}, "BackendState":"Running"}
    assert ts.identity(status) == (HOST,LOGIN,IP)
    for field,value in [("Online",False),("DNSName",HOST+".invalid"),("TailscaleIPs",["127.0.0.1"])]:
        with pytest.raises(ValueError):
            ts.identity({**status,"Self":{**status["Self"],field:value}})
    for name in [CF,HOST+".invalid","bad..ts.net","a/b.t.ts.net"]:
        with pytest.raises(ValueError):
            gateway.Gateway(name, WEB, None, None, mode="tailscale",login=LOGIN)
    for mode in ("mcp","tailscale","invalid"):
        with pytest.raises(ValueError):
            gateway.Gateway(CF, WEB, READ, None, mode=mode)
    assert gateway.tail_ip("fd7a:115c:a1e0::1") == "fd7a:115c:a1e0::1"


def test_web():
    asyncio.run(web())


async def web():
    calls = []

    def reads(r):
        # The signed-in phone mirrors production and never uses the shared, restricted proxy.
        assert (r.method,r.url.host,r.url.port) == ("GET","127.0.0.1",8283)
        assert r.headers.get_list("x-prism-owner") == ["1"]
        assert not {"cookie","authorization","tailscale-user-login","x-forwarded-for"} & set(r.headers)
        calls.append(r.url.path)
        return httpx.Response(200,text="<dialog></dialog>")

    async with httpx.AsyncClient(transport=httpx.MockTransport(reads)) as client:
        app = gateway.Gateway(HOST,WEB,None,client,mode="tailscale",login=LOGIN)
        transport = httpx.ASGITransport(app)
        async with httpx.AsyncClient(base_url=ORIGIN,transport=transport) as c:
            for key in HEADERS:
                bad = {k:v for k,v in HEADERS.items() if k!=key}
                assert (await c.get("/",headers=bad)).status_code == 403
                assert (await c.get("/",headers=[*HEADERS.items(),(key,HEADERS[key])])).status_code == 403
            c.headers.update(HEADERS)
            for bad in [{"Host":"other.tail123.ts.net"}, {"X-Forwarded-Host":CF},
                        {"Tailscale-Funnel-Request":"?1"}, {"Tailscale-User-Login":"guest@example.invalid"},
                        {"X-Forwarded-Proto":"http"}]:
                assert (await c.get("/",headers=bad)).status_code == 403
            for bad in ["127.0.0.1",IP+", "+IP,"192.0.2.1","::1","100.64.0.1:22"]:
                assert (await c.get("/",headers={"X-Forwarded-For":bad})).status_code == 400
            c.headers["cf-connecting-ip"]="192.0.2.1"
            assert (await c.get("/")).status_code == 200
            assert (IP,"all") in app.limits and ("192.0.2.1","all") not in app.limits
            path = "/api/gui/v1/health"
            run = "/api/gui/v1/snapshot?view=live-status"
            forged = {"X-Prism-Owner":"1"}
            for url in (path,run):
                assert (await c.get(url,headers=forged)).status_code == 401
            assert (await c.post("/mcp",headers={"Authorization":"Bearer "+READ})).status_code == 404
            assert (await c.post("/login",data={"token":WEB},headers={"Origin":"https://"+CF})).status_code == 403
            c.headers["Origin"]=ORIGIN
            assert (await c.post("/login",data={"token":READ})).status_code == 401
            login = await c.post("/login",data={"token":WEB})
            assert login.status_code == 303
            assert all(k in login.headers["set-cookie"].lower() for k in
                       ("max-age=28800","secure","httponly","samesite=strict","__host-"))
            assert "로그아웃" in (await c.get("/")).text
            assert (await c.get(path,headers=forged)).status_code == 200
            views = [run,run+"&ticker=010060","/api/gui/v1/snapshot?view=live-policy"]
            for url in views:
                assert (await c.get(url,headers=forged)).status_code == 200
            files = ["/gui/new-view.mjs","/policy-lab/runtime/market.mjs","/api/gui/v1/watchlist","/api/gui/v1/pipelines",
                     "/api/gui/v1/symbol-days","/api/gui/v1/symbol-chart","/api/gui/v1/policy-lab"]
            for url in files:
                assert (await c.get(url)).status_code == 200
            assert (await c.get("/api/gui/v1/symbol-days?ticker=005930&limit=20")).status_code == 200
            assert (await c.get("/api/gui/v1/symbol-chart?ticker=005930&day=2026-01-05")).status_code == 200
            assert (await c.get("/api/gui/v1/symbol-chart?ticker="+"0"*250)).status_code == 400
            assert (await c.get("/api/gui/v1/policy-lab?ticker=005930")).status_code == 200
            assert (await c.get("/api/gui/v1/watchlist?ticker=005930")).status_code == 400
            for url in ["/api/simulation-runs","/api/minute-dataset","/api/gui/v1/kis-account","/api/gui/v1/live-policy",
                        "/api/gui/v1/health/x","/gui/","/index.html","/gui/%2e%2e/index.html","/gui/a%2fb"]:
                assert (await c.get(url)).status_code == 404
            assert (await c.post(run)).status_code == 405
            assert (await c.post("/api/gui/v1/live-policy")).status_code == 405
            assert (await c.get("/mcp")).status_code == 404
            assert (await c.get(path,headers={"Tailscale-User-Login":"guest"})).status_code == 403
            app.sessions[c.cookies[gateway.COOKIE]]=0
            assert (await c.get(path)).status_code == 401
            await c.post("/login",data={"token":WEB})
            assert (await c.post("/logout")).status_code == 303
            assert not app.sessions and (await c.get(path)).status_code == 401
            assert calls == ["/",path]+["/api/gui/v1/snapshot"]*3+files+["/api/gui/v1/symbol-days","/api/gui/v1/symbol-chart","/api/gui/v1/policy-lab"]
            for i in range(10):
                r = await c.post("/login",data={"token":"bad"},headers={"cf-connecting-ip":f"192.0.2.{i}"})
            assert r.status_code == 429
        remote = httpx.ASGITransport(app,client=(IP,8888))
        async with httpx.AsyncClient(base_url=ORIGIN,transport=remote,headers=HEADERS) as c:
            assert (await c.get("/")).status_code == 403


def test_mcp_only():
    asyncio.run(mcp())


async def mcp():
    calls = []
    def upstream(r):
        calls.append((r.method,r.url.path,r.headers["authorization"]))
        return httpx.Response(200,json={})

    async with httpx.AsyncClient(transport=httpx.MockTransport(upstream)) as client:
        app = gateway.Gateway(CF,None,READ,client,MON,mode="mcp")
        async with httpx.AsyncClient(base_url="https://"+CF,transport=httpx.ASGITransport(app),
                headers={"X-Forwarded-Proto":"https","CF-Connecting-IP":"192.0.2.1"}) as c:
            for path in ("/","/login","/logout","/api/gui/v1/health","/gui/app.mjs","/mcp/"):
                for method in ("GET","POST"):
                    assert (await c.request(method,path)).status_code == 404
            assert (await c.post("/mcp")).status_code == 401
            for token,name,expected in [(WEB,"health",401),(MON,"health",403),(READ,"monitor",403),
                                        (MON,"monitor",200),(READ,"health",200)]:
                call=dict(jsonrpc="2.0",method="tools/call",params={"name":name})
                r=await c.post("/mcp",headers={"Authorization":"Bearer "+token},json=call)
                assert r.status_code == expected
            assert calls == [("POST","/mcp","Bearer "+v) for v in (MON,READ)]


def test_signed_self_check_and_distinct_state(tmp_path,monkeypatch):
    monkeypatch.setattr(run,"STATE",tmp_path/"quick.json")
    monkeypatch.setattr(run,"CONFIG",tmp_path)
    monkeypatch.setattr(ts,"WEB_STATE",tmp_path/"tailscale-web.json")
    run.publish(CF,True,"mcp")
    ts.publish(HOST,True)
    assert (tmp_path/"url").read_text().strip()=="https://"+CF+"/mcp"
    assert json.loads(ts.WEB_STATE.read_text())["host"]==HOST
    assert json.loads(run.STATE.read_text())["mode"]=="mcp"
    ts.publish("",False)
    assert not json.loads(ts.WEB_STATE.read_text())["ok"]
    assert json.loads(run.STATE.read_text())["ok"]
    asyncio.run(check_probe())


async def check_probe():
    app=gateway.Gateway(HOST,WEB,None,None,mode="tailscale",login=LOGIN)
    async def simulate(req):
        assert req.url.host==IP and req.headers["host"]==req.extensions["sni_hostname"]==HOST
        assert req.headers["x-forwarded-for"]=="192.0.2.1" and "authorization" not in req.headers
        req.headers.update(HEADERS)
        return await httpx.ASGITransport(app).handle_async_request(req)
    async with httpx.AsyncClient(transport=httpx.MockTransport(simulate)) as c:
        assert await run.probe(c,app,"/api/gui/v1/health","GET",401,ip=IP)
        assert await run.probe(c,app,"/mcp","POST",404,ip=IP)
    async with httpx.AsyncClient(transport=httpx.MockTransport(lambda r:httpx.Response(401))) as c:
        assert not await run.probe(c,app,"/api/gui/v1/health","GET",401,ip=IP)
