"""Shared closed lists enforced independently at the tunnel and at loopback."""
import json
import re
import secrets


def credentials(bearer, monitor, web=None):
    values = [bearer] + ([monitor] if monitor is not None else []) + ([web] if web is not None else [])
    if len(set(values)) != len(values) or not all(re.fullmatch("[A-Za-z0-9_-]{43,128}", v) for v in values):
        raise ValueError("invalid or reused credential")
    return {role: ("Bearer "+value).encode() for role, value in (("read", bearer), ("monitor", monitor))
            if value is not None}


def role(headers, credentials):
    auth = headers.getlist("authorization")
    if len(auth) == 1:
        for key, expected in credentials.items():
            if secrets.compare_digest(auth[0].encode("latin1"), expected):
                return key
    return None


def allowed(call, role):
    if not isinstance(call, dict) or call.get("jsonrpc") != "2.0":
        return False
    method = call.get("method")
    if method == "tools/call":
        p = call.get("params")
        if not isinstance(p, dict):
            return False
        if role == "monitor":
            return (p.get("name") == "monitor" and p.get("arguments", {}) == {}
                    and p.keys() <= {"name", "arguments", "_meta"})
        return role == "read" and p.get("name") in ("health", "watchlist", "snapshot", "symbol_days", "real_account")
    return method in ("initialize", "notifications/initialized", "ping", "tools/list")


def parse(raw):
    def unique(pairs):
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise ValueError("duplicate field")
        return obj
    return json.loads(raw.decode("utf-8"), object_pairs_hook=unique)


async def small(request, limit):
    body = bytearray()
    async for chunk in request.stream():
        if len(body)+len(chunk) > limit:
            raise ValueError("oversize")
        body.extend(chunk)
    return bytes(body)
