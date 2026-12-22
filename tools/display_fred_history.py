"""Fetch public FRED daily/monthly observations for charts only (WSL)."""
import csv
import json
import math
import os
import tempfile
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, timedelta, timezone
from http.client import HTTPException
from pathlib import Path
from urllib.error import HTTPError
from urllib.request import HTTPRedirectHandler, build_opener

INDICES = ("NASDAQCOM", "SP500", "VIXCLS")
MONTHLY = ("CPIAUCSL", "UNRATE")
CODES = INDICES + MONTHLY + ("DEXKOUS", "DGS2", "DGS10", "DFEDTARU")
KST = timezone(timedelta(hours=9))


def stamp():
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


class NoRedirect(HTTPRedirectHandler):
    def redirect_request(self, *args):
        return None


def download(code, start, end):
    url = f"https://fred.stlouisfed.org/graph/fredgraph.csv?id={code}&cosd={start}&coed={end}"
    with build_opener(NoRedirect()).open(url, timeout=12) as response:
        if response.status != 200:
            raise ValueError()
        return response.read(65537)


def parse(data, code, start, end):
    if len(data) > 65536:
        raise ValueError()
    reader = csv.reader(data.decode("utf-8-sig").splitlines(), strict=True)
    if next(reader, None) != ["observation_date", code]:
        raise ValueError()
    previous = None
    rows = []
    for day, raw in reader:
        d = date.fromisoformat(day)
        if d.isoformat() != day or not start <= d <= end or (previous and d <= previous):
            raise ValueError()
        if code in MONTHLY and d.day != 1:
            raise ValueError()
        previous = d
        if raw in ("", "."):
            continue
        value = float(raw)
        if not math.isfinite(value) or (code in INDICES and value <= 0):
            raise ValueError()
        rows.append({"date": day, "value": value})
    return rows[::-1]


def refresh(code, today, old):
    start = today - timedelta(days=400)
    # FRED rounds monthly requests down to the first of the month.
    if code in MONTHLY and start.day != 1:
        start = (start.replace(day=1) + timedelta(days=31)).replace(day=1)
    end = today - timedelta(days=int(code in INDICES))
    try:
        rows = parse(download(code, start, end), code, start, end)
        # A truncated series must not replace previously published observations.
        prior = {r["date"] for r in old["rows"] if r["date"] >= start.isoformat()}
        covered = (len(rows) >= 10 if code in MONTHLY else
                   len(rows) >= 200 and date.fromisoformat(rows[0]['date']) -
                   date.fromisoformat(rows[-1]['date']) >= timedelta(days=365))
        if covered and prior.issubset(r["date"] for r in rows):
            return dict(received=stamp(), error=None, rows=rows)
        error = "partial"
    except HTTPError as exc:
        exc.close()
        error = "http"
    except (HTTPException, OSError):
        error = "network"
    except (ValueError, csv.Error):
        error = "invalid"
    return dict(old, error=error)


def publish(path, data):
    with tempfile.NamedTemporaryFile(mode="w", dir=path.parent, delete=False) as tmp:
        try:
            json.dump(data, tmp, allow_nan=False, separators=(",", ":"))
            tmp.flush()
            os.fsync(tmp.fileno())
            os.replace(tmp.name, path)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def main():
    try:
        import fcntl

        root = Path(os.environ["PRISM_DISPLAY_FRED_ROOT"])
        if not root.is_absolute() or root.resolve() != root or root == Path("/"):
            raise ValueError()
        root.mkdir(mode=0o700, parents=True, exist_ok=True)
        directory = os.open(root, os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            fcntl.flock(directory, fcntl.LOCK_EX | fcntl.LOCK_NB)
            path = root / "history.json"
            if path.is_symlink() or (path.exists() and (not path.is_file() or path.stat().st_size > 524288)):
                raise ValueError()
            now = stamp()
            today = datetime.fromisoformat(now.replace("Z", "+00:00")).astimezone(KST).date()
            keys = ["FRED." + code for code in CODES]
            old = {}
            if path.exists():
                data = json.loads(path.read_bytes())
                old = data["series"]
                if data["version"] != 1 or set(old) != set(keys) or data["checkedAt"] > now:
                    raise ValueError()
            with ThreadPoolExecutor(max_workers=3) as pool:
                jobs = {k: pool.submit(refresh, code, today, old.get(k, dict(received=None, rows=[])))
                        for k, code in zip(keys, CODES)}
                series = {key: job.result() for key, job in jobs.items()}
            checked = stamp()
            if checked < now or any((item["received"] or "") > checked for item in series.values()):
                raise ValueError()
            publish(path, dict(version=1, checkedAt=checked, series=series))
            os.fsync(directory)
        finally:
            os.close(directory)
        errors = {k: v["error"] for k, v in series.items() if v["error"]}
        print(json.dumps(dict(checkedAt=checked, errors=errors)))
        return int(bool(errors))
    except (OSError, ValueError, KeyError, TypeError, AttributeError, RecursionError):
        print("FRED display cache unavailable")
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
