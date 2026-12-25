"""One explicitly configured ingress per process. Web reads use the existing private GET allowlist.
MCP requests have a separate credential and a closed tool list.
"""
import asyncio
import gzip
import hmac
import ipaddress
import os
from pathlib import Path
import re
import secrets
import ssl
import stat
import time
from urllib.parse import parse_qs

import httpx
from starlette.requests import Request
from starlette.responses import HTMLResponse, RedirectResponse, Response

from tools.status_mcp.server import PORT
from tools.status_mcp.access import allowed, credentials, parse, role, small

CONFIG = Path.home()/".config/prism-quick"
STATE = Path.home()/".local/state/prism-swing-health/quick.json"
HOST = re.compile(r"[a-z0-9-]{1,63}\.trycloudflare\.com")
LABEL = r"[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?"
TAIL_HOST = re.compile(rf"{LABEL}\.{LABEL}\.ts\.net")
TAIL_NETS = (ipaddress.ip_network("100.64.0.0/10"), ipaddress.ip_network("fd7a:115c:a1e0::/48"))
COOKIE = "__Host-prism"
# The signed-in phone mirrors production, so a new page file needs no second allowlist. Reads only.
# The shared proxy still serves the other modes and MCP, and it drops the owner header.
ORIGIN = "http://127.0.0.1:8283"
MIRROR = re.compile(r"/|/(?:gui|policy-lab)/[a-zA-Z0-9_./-]+|/api/gui/v1/(?:snapshot|health|watchlist|pipelines|policy-lab|symbol-(?:days|chart))")
QUERIES = ("/api/gui/v1/snapshot", "/api/gui/v1/symbol-days", "/api/gui/v1/symbol-chart",
           "/api/gui/v1/policy-lab")
TTL = 8 * 3600
TEXT = {"text/html", "text/css", "text/javascript", "application/javascript", "application/json", "image/svg+xml"}
LOGIN = """<!doctype html><html lang="ko"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>PRISM · 개인 접속</title>
<style>body{margin:0;background:#f1f6f4;color:#15392f;font:16px system-ui;display:grid;place-items:center;min-height:100svh}
main{width:min(82vw,360px)}strong{letter-spacing:.12em;color:#146f57}h1{font-size:27px;margin:12px 0 32px}
input,button{font:inherit;border:1px solid #abc6bb;border-radius:10px;width:100%;box-sizing:border-box;padding:14px;margin:9px 0}
button{color:white;background:#11604b;cursor:pointer}p{font-size:14px;line-height:1.7;color:#48665c}</style>
<main><strong>PRISM</strong><h1>투자 현황 조회</h1>
<form method="post" action="/login"><label for="token">웹 접속 토큰</label>
<input type="password" name="token" id="token" required maxlength="128" autocomplete="current-password" autofocus>
<button>로그인</button></form><p>조회 전용입니다. 8시간 후 자동으로 로그아웃됩니다.</p></main></html>"""


def web_token():
    with os.fdopen(os.open(CONFIG/"web.token", os.O_RDONLY | os.O_NOFOLLOW)) as f:
        s = os.fstat(f.fileno())
        if not stat.S_ISREG(s.st_mode) or s.st_uid != os.getuid() or s.st_mode & 0o077:
            raise PermissionError("private web token required")
        return f.read(130).strip()


def tail_ip(value):
    address = ipaddress.ip_address(value)
    if "%" in value or not any(address in network for network in TAIL_NETS):
        raise ValueError("invalid tailnet IP")
    return str(address)


def compress(req, response):
    """Shrink a readable GET answer for a browser that asks for gzip. Everything else stays byte for byte."""
    kind = response.headers.get("content-type","").split(";")[0].strip().lower()
    if req.method != "GET" or response.status_code != 200 or kind not in TEXT or len(response.body) <= 1024:
        return
    response.headers["Vary"] = "Accept-Encoding"
    asked = [v.strip().lower().replace(" ","") for v in ",".join(req.headers.getlist("accept-encoding")).split(",")]
    if any(re.fullmatch(r"gzip(;q=(1(\.0{0,3})?|0?\.\d*[1-9]\d*))?", v) for v in asked):
        response.body = gzip.compress(response.body, 6, mtime=0)
        response.headers["Content-Encoding"] = "gzip"
        response.headers["Content-Length"] = str(len(response.body))


class Gateway:
    def __init__(self, host, web, bearer, client, monitor=None, *, mode="combined", login=None):
        if mode == "tailscale":
            if not TAIL_HOST.fullmatch(host) or not login or not login.isascii():
                raise ValueError("invalid Serve identity")
            if bearer is not None or monitor is not None or not re.fullmatch("[A-Za-z0-9_-]{43,128}", web):
                raise ValueError("web credential required")
            self.auth = {}
        else:
            if mode not in ("combined", "mcp") or not HOST.fullmatch(host):
                raise ValueError("invalid configuration")
            if (mode == "mcp") != (web is None):
                raise ValueError("invalid web mode")
            self.auth = credentials(bearer, monitor, web)
        self.mode, self.login = mode, login
        self.host, self.web = host, web.encode() if web else None
        self.client = client
        self.sessions = {}
        self.limits = {}
        self.proof = secrets.token_bytes(32)

    def limited(self, ip, lane, cap):
        now = time.monotonic()
        if len(self.limits) > 4096:
            self.limits = {k:v for k,v in self.limits.items() if v[0] > now}
            if len(self.limits) > 4096:
                return True
        until, count = self.limits.get((ip,lane), (0,0))
        if now >= until:
            until, count = now + 60, 0
        self.limits[ip,lane] = until, count + 1
        return count >= cap

    async def __call__(self, scope, receive, send):
        req = Request(scope, receive)
        try:
            response = await asyncio.wait_for(self.handle(req), timeout=25)
        except (TypeError, ValueError, UnicodeError, RecursionError):
            response = Response(status_code=400)
        except Exception:
            response = Response(status_code=502)
        response.headers.update({"Cache-Control":"private, no-store", "Referrer-Policy":"same-origin",
            "X-Content-Type-Options":"nosniff", "X-Frame-Options":"DENY", "X-Robots-Tag":"noindex, nofollow",
            "Strict-Transport-Security":"max-age=86400",
            "Content-Security-Policy":"default-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'; "
            "form-action 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; script-src 'self'" +
            (" 'unsafe-inline'" if req.scope["path"] == "/gui/pipelines.html" else "")})
        challenge = req.headers.get("x-prism-challenge","")
        if re.fullmatch("[a-f0-9]{32}",challenge):
            response.headers["X-Prism-Proof"] = hmac.digest(self.proof, challenge.encode(), "sha256").hex()
        if self.mode == "tailscale":
            compress(req, response)
        await response(scope, receive, send)

    async def handle(self, req):
        h = req.headers
        if h.getlist("host") != [self.host] or h.getlist("x-forwarded-proto") != ["https"]:
            return Response(status_code=403)
        if self.mode == "tailscale":
            # Only Serve on loopback supplies this identity. Never trust Cloudflare headers here.
            ips = h.getlist("x-forwarded-for")
            if (not req.client or req.client.host != "127.0.0.1" or len(ips) != 1
                    or h.getlist("x-forwarded-host") != [self.host]
                    or h.getlist("tailscale-user-login") != [self.login]
                    or "tailscale-funnel-request" in h):
                return Response(status_code=403)
            ip = tail_ip(ips[0])
        else:
            ips = h.getlist("cf-connecting-ip")
            if len(ips) != 1:
                return Response(status_code=403)
            ip = str(ipaddress.ip_address(ips[0]))
        if self.limited(ip, "all", 360):
            return Response(status_code=429)
        path = req.scope["raw_path"].decode("ascii")
        query = req.scope["query_string"].decode("ascii")
        if not re.fullmatch(r"/[a-zA-Z0-9_./-]*", path) or ".." in path or "//" in path or len(path)>200:
            return Response(status_code=404)
        if query and (path not in QUERIES or len(query)>250):
            return Response(status_code=400)
        if self.mode == "mcp" and path != "/mcp":
            return Response(status_code=404)
        if self.mode == "tailscale" and (path == "/mcp" or path.startswith("/mcp/")):
            return Response(status_code=404)
        if path == "/mcp":
            if "origin" in h:
                return Response(status_code=403)
            lane = role(h, self.auth)
            if lane is None:
                if self.limited(ip, "bad", 12):
                    return Response(status_code=429)
                return Response(status_code=401, headers={"WWW-Authenticate":"Bearer"})
            if req.method != "POST":
                return Response(status_code=405)
            if h.get("content-type","").split(";")[0].strip() != "application/json":
                return Response(status_code=415)
            if self.limited(ip,"mcp",90):
                return Response(status_code=429)
            call = parse(await small(req,16384))
            if not allowed(call, lane):
                return Response(status_code=403)
            headers = {"Authorization": self.auth[lane].decode(), "Accept":"application/json, text/event-stream"}
            if "mcp-protocol-version" in h:
                headers["MCP-Protocol-Version"] = h["mcp-protocol-version"]
            r = await self.client.post(f"https://127.0.0.1:{PORT}/mcp", headers=headers, json=call)
            return Response(r.content, r.status_code, media_type="application/json")

        sid = req.cookies.get(COOKIE, "")
        now = time.monotonic()
        if path in ("/login","/logout") and req.method == "POST":
            if h.getlist("origin") != ["https://"+self.host]:
                return Response(status_code=403)
            res = RedirectResponse("/",303)
            if path == "/logout":
                self.sessions.pop(sid,None)
                res.delete_cookie(COOKIE,secure=True,httponly=True,samesite="strict")
                return res
            if self.limited(ip,"login",8):
                return Response(status_code=429)
            if h.get("content-type","").split(";")[0] != "application/x-www-form-urlencoded":
                return Response(status_code=415)
            form = parse_qs((await small(req,512)).decode("ascii"),max_num_fields=1)
            if not secrets.compare_digest(form.get("token",[""])[0].encode(), self.web):
                return HTMLResponse(LOGIN.replace("조회 전용입니다.","토큰을 확인하십시오."),401)
            self.sessions = {k:v for k,v in self.sessions.items() if v > now}
            if len(self.sessions) >= 128:
                return Response(status_code=429)
            self.sessions.pop(sid,None)
            sid = secrets.token_urlsafe(32)
            self.sessions[sid] = now + TTL
            res.set_cookie(COOKIE,sid,max_age=TTL,secure=True,httponly=True,samesite="strict")
            return res
        if req.method != "GET":
            return Response(status_code=405)
        if self.sessions.get(sid,0) <= now:
            return HTMLResponse(LOGIN) if path in ("/","/login") else Response(status_code=401)
        target = path+("?"+query if query else "")
        if self.mode == "tailscale":
            if not MIRROR.fullmatch(path):
                return Response(status_code=404)
            r = await self.client.get(ORIGIN+target, headers={"X-Prism-Owner":"1"})
        else:
            r = await self.client.get("http://10.255.255.253:8283"+target)
        if r.status_code != 200:
            return Response(status_code=r.status_code)
        body = r.content
        if path == "/":
            body = body.replace(b'</dialog>', '<form method="post" action="/logout"><button>로그아웃</button></form></dialog>'.encode(),1)
        return Response(body, headers={"Content-Type":r.headers["content-type"]})


def local_client():
    tls = ssl.create_default_context(cafile=str(Path.home()/".config/prism-status-mcp/server.crt"))
    return httpx.AsyncClient(verify=tls, trust_env=False, follow_redirects=False, timeout=20)
