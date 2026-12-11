"""Loopback-only preview of the built Swing dashboard; never loads production credentials."""
import argparse
import json
import threading
from functools import partial
from http.server import SimpleHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.error import HTTPError
from urllib.parse import urlsplit
from urllib.request import Request, urlopen

ROOT = Path(__file__).resolve().parents[1]
OUTPUT = ROOT / "dist/swing-dashboard"
API = "/.netlify/functions/"


class PreviewHandler(SimpleHTTPRequestHandler):
    def end_headers(self):
        self.send_header("Cache-Control", "no-store")
        self.send_header("X-PRISM-Preview", "offline-mock")
        self.send_header(
            "Content-Security-Policy",
            "default-src 'self'; connect-src 'self'; "
            "script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; "
            "img-src 'self' data: blob:; font-src 'self' data:; "
            "object-src 'none'; base-uri 'self'; form-action 'self'; "
            "frame-src 'none'; worker-src 'none'",
        )
        super().end_headers()

    def mock_response(self, status, message, head=False):
        body = json.dumps({"message": message, "mode": "offline-mock"}).encode()
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        if not head:
            self.wfile.write(body)

    def do_GET(self):
        if urlsplit(self.path).path.startswith(API):
            self.mock_response(503, "Offline preview: live data unavailable; no upstream request.")
        else:
            super().do_GET()

    def do_HEAD(self):
        if urlsplit(self.path).path.startswith(API):
            self.mock_response(503, "Offline preview: live data unavailable.", head=True)
        else:
            super().do_HEAD()

    def reject_write(self):
        self.mock_response(405, "Offline preview: writes and orders are disabled.")

    do_POST = do_PUT = do_PATCH = do_DELETE = reject_write


def make_server(port=0):
    if not (OUTPUT / "index.html").is_file():
        raise RuntimeError("Run python tools/build_swing_dashboard.py first.")
    return ThreadingHTTPServer(
        ("127.0.0.1", port), partial(PreviewHandler, directory=str(OUTPUT))
    )


def assert_rejected(url, method, status):
    try:
        with urlopen(Request(url, method=method), timeout=5):
            raise AssertionError("Preview API unexpectedly accepted request")
    except HTTPError as error:
        assert error.code == status, error.code
        assert json.load(error)["mode"] == "offline-mock"


def verify():
    from playwright.sync_api import expect, sync_playwright

    with make_server() as server, sync_playwright() as pw:
        thread = threading.Thread(target=server.serve_forever, daemon=True)
        thread.start()
        base = f"http://127.0.0.1:{server.server_port}"
        try:
            assert_rejected(base + API + "minute-dataset", "GET", 503)
            for method in ("POST", "PUT", "PATCH", "DELETE"):
                assert_rejected(base + API + "simulation-runs", method, 405)
            browser = pw.chromium.launch()
            try:
                for width in (390, 1280):
                    context = browser.new_context(
                        viewport={"width": width, "height": 844},
                        service_workers="block",
                    )
                    page = context.new_page()
                    errors = []
                    page.on("pageerror", lambda error: errors.append(str(error)))
                    page.route("**/*", lambda route: route.continue_()
                               if route.request.url.startswith(base + "/") else route.abort())
                    page.goto(base + "/#dashboard")
                    for tab, section in (
                        ("market-intelligence", "market-intelligence"),
                        ("agentic-decision", "agentic-decision"),
                        ("paper-trading", "paper-trading"),
                        ("dashboard", "dashboard"),
                    ):
                        # Navigate by hash as mobile navigation may be collapsed.
                        target = page.locator(f'[data-main="{tab}"]').get_attribute("href")
                        page.evaluate("(target) => location.hash = target", target)
                        expect(page.locator("#" + section)).to_be_visible()
                    assert not errors, errors
                    context.close()
                    print(f"PASS offline preview navigation and write boundary, {width}px")
            finally:
                browser.close()
        finally:
            server.shutdown()
            thread.join()


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--serve", action="store_true", help="Open a local-only manual preview")
    parser.add_argument("--port", type=int, default=8765)
    args = parser.parse_args()
    if args.serve:
        with make_server(args.port) as server:
            print(f"Offline preview: http://127.0.0.1:{server.server_port}", flush=True)
            server.serve_forever()
    else:
        verify()
