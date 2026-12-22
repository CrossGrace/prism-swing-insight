"""Read-only daily US spot-index observations, without cache or order access."""
import csv
import math
import re
from concurrent.futures import ThreadPoolExecutor
from datetime import date, datetime, time, timedelta, timezone
from http.client import HTTPException
from io import BytesIO
from urllib.error import HTTPError
from urllib.parse import urlencode
from urllib.request import Request, build_opener
from zoneinfo import ZoneInfo

from mi_service.store import decode, require
from swing_insight.kis_minutes import BASE_URL
from tools import display_fred_history as fred
from tools.pointb_local import minute_client

SYMBOLS = {"SP500": "SPX", "NASDAQCOM": "COMP", "VIXCLS": "VIX"}
CBOE = "https://cdn-api.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv"
KIS_PATH = "/uapi/overseas-price/v1/quotations/inquire-daily-chartprice"
ERRORS = (HTTPException, OSError, ValueError, KeyError, TypeError, AttributeError,
          OverflowError, RecursionError, csv.Error)


def _window(at):
    ny = at.astimezone(ZoneInfo("America/New_York"))
    latest = ny.date() - timedelta(days=int(ny.time() < time(16, 15)))
    end = min(latest, at.astimezone(fred.KST).date() - timedelta(days=1))
    while end.weekday() >= 5:
        end -= timedelta(days=1)
    return end - timedelta(days=59), end


def _read(request, limit):
    try:
        with build_opener(fred.NoRedirect()).open(request, timeout=7) as response:
            require(response.status == 200)
            data = response.read(limit + 1)
            size = response.headers.get("Content-Length")
            require(0 < len(data) <= limit and (size is None or int(size) == len(data)))
            return data
    except HTTPError as error:
        error.close()
        raise ValueError("source unavailable") from None


def _broker_open(request, *, timeout):
    # The minute client handles JSON decoding and rate limits, including OAuth.
    # Bound both bodies and reject duplicate JSON keys before consuming either.
    raw = _read(request, 131072)
    require(isinstance(decode(raw), dict))
    return BytesIO(raw)


def _close(raw):
    require(isinstance(raw, str) and re.fullmatch(r"[0-9]+(?:\.[0-9]+)?", raw))
    value = float(raw)
    require(math.isfinite(value) and value > 0)
    return value


def _kis(client, code, start, end):
    symbol = SYMBOLS[code]
    query = urlencode({
        "FID_COND_MRKT_DIV_CODE": "N", "FID_INPUT_ISCD": symbol,
        "FID_INPUT_DATE_1": start.strftime("%Y%m%d"), "FID_INPUT_DATE_2": end.strftime("%Y%m%d"),
        "FID_PERIOD_DIV_CODE": "D",
    })
    request = Request(f"{BASE_URL}{KIS_PATH}?{query}", headers={
        "authorization": f"Bearer {client.token}", "appkey": client.app_key,
        "appsecret": client.app_secret, "tr_id": "FHKST03030100", "custtype": "P",
        "content-type": "application/json; charset=utf-8",
    })
    payload = client._get_json(request)
    require(payload["rt_cd"] == "0" and payload["output1"]["stck_shrn_iscd"] == symbol)
    require(isinstance(payload["output2"], list))
    rows = []
    for bar in payload["output2"]:
        raw = bar["stck_bsop_date"]
        day = datetime.strptime(raw, "%Y%m%d").date()
        require(day.strftime("%Y%m%d") == raw and start <= day <= end)
        rows.append(dict(date=day.isoformat(), value=_close(bar["ovrs_nmix_prpr"])))
    return rows


def _cboe(start, end):
    data = _read(CBOE, 1048576)
    reader = csv.reader(data.decode("utf-8-sig").splitlines(), strict=True)
    require(next(reader, None) == ["DATE", "OPEN", "HIGH", "LOW", "CLOSE"])
    rows = []
    for raw, _, _, _, close in reader:
        day = datetime.strptime(raw, "%m/%d/%Y").date()
        if start <= day <= end:
            require(day.strftime("%m/%d/%Y") == raw)
            rows.append(dict(date=day.isoformat(), value=_close(close)))
    return rows[::-1]


def _fred(code, start, end):
    url = f"https://fred.stlouisfed.org/graph/fredgraph.csv?id={code}&cosd={start}&coed={end}"
    return fred.parse(_read(url, 65536), code, start, end)


def _observations(source, getter, *args):
    try:
        rows = getter(*args)
        received = fred.stamp()
        values = {}
        previous = None
        for row in rows:
            day = row["date"]
            require(date.fromisoformat(day).weekday() < 5 and (previous is None or day < previous))
            values[day] = dict(row, source=source, received=received)
            previous = day
        return values
    except ERRORS:
        return {}


def fetch():
    """Prefer Cboe VIX, then KIS, then FRED per date. Missing series stay empty."""
    start, end = _window(datetime.now(timezone.utc))
    result = {code: {} for code in SYMBOLS}
    with ThreadPoolExecutor(max_workers=4) as pool:
        cboe = pool.submit(_observations, "CBOE", _cboe, start, end)
        backup = {code: pool.submit(_observations, "FRED", _fred, code, start, end)
                  for code in SYMBOLS}
        try:
            client = minute_client()
            client._opener = _broker_open
            client.ensure_token()
        except ERRORS:
            client = None
        if client is not None:
            for code in SYMBOLS:
                if code == "VIXCLS" and end.isoformat() in cboe.result():
                    continue
                result[code] = _observations("KIS", _kis, client, code, start, end)
        result["VIXCLS"].update(cboe.result())
        for code in SYMBOLS:
            result[code] = {**backup[code].result(), **result[code]}
    return {code: [rows[d] for d in sorted(rows, reverse=True)] for code, rows in result.items()}
