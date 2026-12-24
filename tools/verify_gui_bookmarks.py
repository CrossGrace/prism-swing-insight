"""Exercise both dashboard entrypoints with a disposable SQLite store and loopback server."""
import os
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

ROOT = Path(__file__).resolve().parents[1]
RUN = "11111111-1111-1111-1111-111111111111"
SERVER = """
import {createLocalDashboardServer} from './server/local-dashboard.mjs';
import {createRun} from './server/handlers/simulation-runs.mjs';
import {createPrismLocalStore} from './tools/prism_local_store.mjs';
import {POINT_A} from './dashboard/swing/policy-lab/runtime/point-a.mjs';

const day = '2026-11-26';
const bars = low => [['090000',100000,100000,low,100000,1000],
  ['090100',100000,120000,100000,110000,1000],['151900',100000,100000,100000,100000,1000]];
const dataset = {version:1,ticker:'010060',validationStart:day,
  sessions:[['2026-11-25',bars(100000)],[day,bars(94000)]]};
const run = createRun(dataset,{policy:{...POINT_A.policy,entryMode:'restingLadder',name:'GUI replay'},
  scope:'all',start:day,end:day,initialCapital:10000000});
await createPrismLocalStore()('prism_simulation_runs',{}, {method:'POST',
  body:JSON.stringify({id:process.argv[1],owner_id:'local',...run})});
const server = createLocalDashboardServer();
server.listen(0,'127.0.0.1',()=>console.log(server.address().port));
"""


def verify_page(browser, origin, width):
    from playwright.sync_api import expect

    mobile = width == 320
    context = browser.new_context(viewport={"width": width, "height": 800}, has_touch=mobile,
                                  service_workers="block")
    violations = []

    def restrict(route):
        request = route.request
        if request.method == "GET" and request.url.startswith(origin + "/"):
            route.continue_()
        else:
            violations.append("unexpected method or origin")
            route.abort()

    context.route("**/*", restrict)
    page = context.new_page()
    page.on("pageerror", lambda _: violations.append("page error"))
    page.set_default_timeout(8000)
    try:
        for path, target, selector in [
            ("/#dashboard", "#dashboard", "#dashboard"),
            ("/#results", "#results", "#results"),
            ("/#editor", "#editor", "#editor"),
            ("/policy-lab/index.html", "#editor", "#editor"),
            ("/#results/" + RUN, "#results/" + RUN, "#result-detail"),
            ("/#results/v3-S00", "#results/v3-S00", "#result-detail"),
            ("/#research/v3", "#research/v3", "#v3-rows tr"),
        ]:
            page.goto(origin + path, wait_until="commit")
            expect(page).to_have_url(origin + "/index.html" + target)
            expect(page.locator(selector).first).to_be_visible()
            if target.endswith(RUN):
                expect(page.locator("#result-title")).to_have_text("GUI replay")
            if target.endswith("S00"):
                expect(page.locator("#result-title")).to_contain_text("S00")

        # Addresses of the five older tabs open the page that replaced them.
        for old, new, text in [
            ("live-policy", "live-status", "OCI홀딩스 자동매매"),
            ("live-status/010060", "symbol/010060/live", ""),
            ("paper-policy", "symbol/010060/paper", ""),
            ("market-intelligence/010060", "market-intelligence", ""),
            ("paper-policy/010120", "research/010120", "더 이상 운용하지 않는 종목입니다"),
        ]:
            page.goto(origin + "/#/" + old)
            expect(page).to_have_url(origin + "/#/" + new)
            expect(page.locator("#content")).to_contain_text(text)
            open_item = page.locator('.primary-nav a[aria-current="page"]')
            expect(open_item).to_have_attribute("data-tab-id", new.split("/")[0])
            assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        assert page.evaluate("document.documentElement.scrollWidth <= innerWidth")
        assert not violations, violations
        print(f"{width}px bookmarks, moved addresses and GET requests passed")
    finally:
        context.close()


def verify():
    from playwright.sync_api import sync_playwright

    with TemporaryDirectory(prefix="prism-gui-browser-") as root:
        env = {name: os.environ[name] for name in ("PATH", "SystemRoot", "WINDIR") if name in os.environ}
        env["PRISM_STORAGE_ROOT"] = root
        command = ["node", "--max-old-space-size=128", "--input-type=module", "-e", SERVER, RUN]
        with subprocess.Popen(command, cwd=ROOT, env=env, text=True, stdout=subprocess.PIPE) as server:
            try:
                origin = f"http://127.0.0.1:{int(server.stdout.readline())}"
                with sync_playwright() as playwright:
                    browser = playwright.chromium.launch(chromium_sandbox=True)
                    try:
                        for width in (320, 1280):
                            verify_page(browser, origin, width)
                    finally:
                        browser.close()
            finally:
                server.terminate()


if __name__ == "__main__":
    verify()
