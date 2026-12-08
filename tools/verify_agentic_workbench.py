"""Offline Chromium end-to-end workbench smoke; never invokes real providers."""
import json
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from playwright.sync_api import sync_playwright, expect

root = Path(__file__).resolve().parents[1] / "dashboard" / "swing"
handler = partial(SimpleHTTPRequestHandler, directory=str(root))
server = ThreadingHTTPServer(("127.0.0.1", 0), handler)
threading.Thread(target=server.serve_forever, daemon=True).start()
day = "2026-11-26"
other = "2026-11-30"
rid = "12345678-1234-4234-8234-123456789abc"
record = dict(target_date=day, mode="retrospective", as_of=day+"T08:59:59+09:00",
              completed_at=day+"T16:00:00+09:00", opinion=dict(action="ALLOW", market="시장 분석", sector="업종 분석", company="기업 분석", rationale="판단 근거", evidence_ids=["fixture"]), evidence=[dict(id="fixture", kind="macro", text="시험 자료", availableAt=day+"T08:00:00+09:00")])
submitted = []
def respond(route):
    from urllib.parse import urlparse, parse_qs
    parsed = urlparse(route.request.url)
    name = parsed.path.rsplit("/",1)[-1]
    q = parse_qs(parsed.query)
    if name == "agent-decisions":
        result = [] if q.get("date", [day])[0] != day else [record]
        route.fulfill(json=result)
    elif name == "minute-dataset":
        route.fulfill(json={"sessions":[[day,[]],[other,[]]]}, headers={"X-Dataset-Id":"a"*64})
    elif name == "agent-order-plans":
        route.fulfill(json={**record,"adjustment":{"entryDip":5,"spacing":0.6,"targets":[3,8,15]}})
    elif name == "agentic-jobs":
        if route.request.method == "POST":
            submitted.append(route.request.post_data_json)
            route.fulfill(status=202,json={"id":123,"runId":rid})
        else:
            route.fulfill(json={"status":"in_progress"})
    else:
        route.fulfill(json=[])
try:
    with sync_playwright() as pw:
        browser = pw.chromium.launch()
        for viewport in [{"width":1280,"height":900},{"width":390,"height":844}]:
            page = browser.new_page(viewport=viewport)
            errors=[]
            page.on("pageerror", lambda error: errors.append(str(error)))
            page.route("**/.netlify/functions/**", respond)
            page.goto(f"http://127.0.0.1:{server.server_port}/#agentic-decision")
            expect(page.locator("#a1-detail")).to_be_visible()
            expect(page.locator("#aw-a1-state")).to_have_text("매수 허용")
            page.locator('[data-aw-tab="history"]').click()
            expect(page.locator("#aw-history-rows tr")).to_have_count(1)
            page.locator("#aw-history-rows button").click()
            expect(page.locator("#a1-detail")).to_be_visible()
            page.locator('[data-aw-tab="planner"]').click()
            page.locator("#l4-plan button").click()
            expect(page.locator("#aw-diff")).to_be_visible()
            page.locator('[data-aw-tab="simulation"]').click()
            page.locator('#a1-simulate [name="start"]').fill(day)
            page.locator('#a1-simulate [name="end"]').fill(other)
            page.locator('#a1-simulate [name="runMode"]').select_option("stateful")
            page.locator("#a1-simulate button").click()
            expect(page.locator("#a1-run-status")).to_contain_text("서버 작업 등록")
            assert submitted[-1]["ticker"] == "010060"
            assert submitted[-1]["start"] == day
            assert "bars" not in submitted[-1]
            page.reload()
            page.locator('[data-aw-tab="simulation"]').click()
            page.locator("#aw-job-refresh").click()
            expect(page.locator("#a1-run-status")).to_contain_text("in_progress")
            assert not errors, errors
            page.close()
        browser.close()
finally:
    server.shutdown()
