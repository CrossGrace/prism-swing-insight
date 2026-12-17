"""Loopback-only, bounded, read-only projection of one SQLite snapshot."""
import json
import sqlite3
import threading
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import parse_qsl, urlsplit

from .store import VERSION, TABLES, connect, day, encode, instant, lane, local_day, now, require, token, unsigned


def query(db, route, params):
    params = params.copy()
    clock = now()
    cut = instant(params.pop("asOf", clock))
    require(cut <= clock)
    today = local_day(cut)
    result = dict(api=1, schema=VERSION, lane=lane(db), asOf=cut, date=today, pit=False)
    if route == "coverage":
        from .coverage import coverage
        require(not params)
        result.update(coverage(db, today, cut))
        return result
    if route == "status":
        require(not params)
        daily = db.execute("""SELECT * FROM receipts WHERE source='daily.v1' AND target='pair'
            AND day=? AND at<=? ORDER BY seq DESC LIMIT 1""", (today, cut)).fetchone()
        result["daily"] = dict(daily) if daily else {"status": "no_run"}
        result["coverage"] = [dict(r) for r in db.execute("""
            SELECT kind, entity, origin, quality, source, CASE WHEN kind='series' THEN substr(slot,1,2) ELSE slot END AS interval,
                   min(day) AS first, max(day) AS last, count(distinct day) AS days,
                   max(captured) AS lastCapture, max(available) AS lastAvailable,
                   cast((julianday(?) - julianday(max(captured))) * 86400 AS integer) AS ageSeconds
            FROM records WHERE available<=? AND day<=?
            GROUP BY kind,entity,origin,quality,source,interval ORDER BY lastAvailable DESC LIMIT 100
            """, (cut, cut, today))]
        result["lastReceipt"] = next((dict(r) for r in db.execute(
            "SELECT * FROM receipts WHERE at<=? ORDER BY seq DESC LIMIT 1", (cut,))), None)
        return result

    limit = unsigned(params.pop("limit", "30"))
    offset = unsigned(params.pop("offset", "0"))
    require(1 <= limit <= 100 and 0 <= offset <= 1000000)

    def page(sql, bindings, name="items", start=offset, size=limit):
        rows = list(db.execute(sql + " LIMIT ? OFFSET ?", (*bindings, size + 1, start)))
        items = [dict(r) for r in rows[:size]]
        for item in items:
            if "payload" in item:
                item["payload"] = json.loads(item["payload"])
        if name == "issues" or route == "receipts":
            for item in items:
                if item["source"] == "daily.v1":
                    item["attempt"] = dict(db.execute("""SELECT due_state,due_at,received_at,
                        http_status,response_sha256,session_sha256 FROM daily_attempt_v1 WHERE seq=?""",
                        (item["seq"],)).fetchone())
                    if item["status"] == "partial" or item["reason"] == "accepted_originals":
                        refs = db.execute("SELECT payload FROM daily_attempt_v1 WHERE seq=?",
                                          (item["seq"],)).fetchone()[0]
                        sources = json.loads(refs)
                        if item["reason"] == "accepted_originals":
                            sources = {section["id"]: section["sources"] for section in sources}
                        item["attempt"]["display"] = dict(
                            sources=sources, captured=item["attempt"]["received_at"],
                            available=item["at"], origin="fixture" if result["lane"] == "fixture" else "late",
                            decisionEligible=False, pit=False)
                if item["source"] == "delivery.v1":
                    item["delivery"] = dict(db.execute("""SELECT kind,entity,due_state,due_at,
                        announced_at,received_at FROM receipt_delivery_v1 WHERE seq=?""",
                        (item["seq"],)).fetchone())
        result[name] = items
        result[name + "Next"] = start + size if len(rows) > size else None

    if route == "ai-summaries":
        if "day" in params:
            start = end = day(params.pop("day"))
        else:
            start = day(params.pop("from", "0001-01-01"))
            end = day(params.pop("to", today))
        require(not params and start <= end)
        if not db.execute("SELECT 1 FROM sqlite_master WHERE type='table' AND name='ai_summary_v1'").fetchone():
            return dict(result, items=[], itemsNext=None)
        page("""SELECT * FROM ai_summary_v1 WHERE day BETWEEN ? AND ? AND day<=?
                AND created<=? AND available<=? ORDER BY day DESC,available DESC,rowid DESC""",
             [start, end, today, cut, cut])
        for item in result["items"]:
            item.update(evidenceIds=json.loads(item["evidenceIds"]), late=bool(item["late"]),
                        decisionEligible=False, pit=False)
        return result

    if route == "receipts":
        require(not params)
        page("SELECT * FROM receipts WHERE at<=? ORDER BY seq DESC", [cut])
        return result

    def latest(condition, bindings, **kwargs):
        page(f"""WITH ranked AS (
            SELECT *,row_number() OVER (
            PARTITION BY kind,entity,day,slot,CASE WHEN kind='series' THEN 0 ELSE source END
            ORDER BY CASE origin WHEN 'observed' THEN 1 WHEN 'late' THEN 2 ELSE 3 END,
                     available DESC,captured DESC,inserted DESC,id DESC) AS rank
            FROM records WHERE available<=? AND day<=? AND {condition})
            SELECT * FROM ranked WHERE rank=1 ORDER BY day DESC,slot DESC,entity,kind,source,id""",
             [cut, today, *bindings], **kwargs)

    if route == "today":
        entity = token(params.pop("entity"))
        current_offset = unsigned(params.pop("currentOffset", "0"))
        require(not params and 0 <= current_offset <= 1000000)
        latest("kind='summary' AND day<? AND entity IN ('GLOBAL',?) AND quality IN ('complete','partial')",
               [today, entity], name="previous")
        latest("day=? AND (kind IN ('market','sector') OR (entity IN ('GLOBAL',?) AND kind IN ('stock','summary')))",
               [today, entity], name="current", start=current_offset, size=100)
        page("""SELECT * FROM receipts WHERE day=? AND at<=? AND seq IN (
                    SELECT max(seq) FROM receipts WHERE day=? AND at<=?
                    AND NOT (source IN ('delivery.v1','daily.v1') AND status='not_due') GROUP BY job)
                    AND status<>'complete' ORDER BY seq DESC""",
             [today, cut, today, cut], name="issues", start=0, size=30)
        return result
    require(route in ("history", "chart"))
    entity = token(params.pop("entity"))
    start = day(params.pop("from", "0001-01-01"))
    end = day(params.pop("to", today))
    require(start <= end)
    match = "entity=? AND day BETWEEN ? AND ?"
    values = [entity, start, end]
    if route == "chart":
        interval = params.pop("interval", "1d")
        require(interval in ("1m", "1d") and not params)
        latest(match + " AND kind='series' AND substr(slot,1,2)=? AND quality IN ('complete','partial')",
               values + [interval])
    else:
        kind = params.pop("kind")
        require(kind in TABLES and not params)
        page(f"""SELECT * FROM {kind} WHERE available<=? AND day<=? AND {match}
                 ORDER BY day DESC,slot DESC,available DESC,inserted DESC,id DESC""", [cut, today] + values)
    return result


class Handler(BaseHTTPRequestHandler):
    def log_message(self, *args):
        pass

    def send_error(self, code, *args):
        self.reply(405 if code == 501 else code, {"error": "request_rejected"})

    def reply(self, code, value):
        body = encode(value).encode()
        self.send_response(code)
        self.send_header("Content-Type", "application/json")
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if self.command != "HEAD":
            self.wfile.write(body)

    def do_GET(self):
        try:
            require(len(self.path) <= 2048 and self.headers.get_all("Host") ==
                    [f"127.0.0.1:{self.server.server_port}"])
            require("Origin" not in self.headers and "Transfer-Encoding" not in self.headers
                    and "Content-Length" not in self.headers)
            url = urlsplit(self.path)
            require(not url.scheme and not url.netloc and not url.fragment)
            if url.path not in {"/v1/" + r for r in ("status", "receipts", "history", "chart", "today", "ai-summaries", "coverage")}:
                return self.reply(404, {"error": "unknown_route"})
            pairs = parse_qsl(url.query, strict_parsing=True, keep_blank_values=True, max_num_fields=10)
            require(len(dict(pairs)) == len(pairs))
            with connect(self.server.root) as db:
                value = query(db, url.path[4:], dict(pairs))
        except (ValueError, KeyError, OverflowError):
            return self.reply(400, {"error": "invalid_request"})
        except (sqlite3.Error, OSError):
            return self.reply(503, {"error": "storage_unavailable"})
        self.reply(200, value)


class Server(ThreadingHTTPServer):
    def __init__(self, root, port):
        self.root = root
        self.slots = threading.BoundedSemaphore(8)
        super().__init__(("127.0.0.1", port), Handler)

    def process_request(self, request, address):
        request.settimeout(4)
        if not self.slots.acquire(False):
            return self.shutdown_request(request)
        super().process_request(request, address)

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.slots.release()

    def handle_error(self, request, address):
        pass
