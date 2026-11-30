#!/usr/bin/env python3
"""Read-only KIS token + domestic minute-chart connectivity check.

This script calls only /oauth2/tokenP and the domestic minute-chart GET endpoint.
It never imports the trading package, reads an account number, or sends an order.
Secret values and market-bar values are never printed.
"""

from __future__ import annotations

import json
import os
import re
import sys
from datetime import date, datetime, timedelta
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo

BASE_URL = "https://openapi.koreainvestment.com:9443"
TOKEN_PATH = "/oauth2/tokenP"
MINUTE_PATH = "/uapi/domestic-stock/v1/quotations/inquire-time-dailychartprice"
MINUTE_TR_ID = "FHKST03010230"
TIMEOUT_SECONDS = 20


def _safe_code(payload: object) -> str:
    """Return only a short, validated KIS code suitable for a log."""
    if not isinstance(payload, dict):
        return "UNKNOWN"
    for field in ("msg_cd", "error_code"):
        code = payload.get(field)
        if isinstance(code, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,32}", code):
            return code
    return "UNKNOWN"


def _json_response(request: Request) -> dict:
    with urlopen(request, timeout=TIMEOUT_SECONDS) as response:
        body = response.read()
    payload = json.loads(body.decode("utf-8"))
    if not isinstance(payload, dict):
        raise ValueError("Unexpected response shape")
    return payload


def _validate_inputs() -> tuple[str, str, str, str]:
    app_key = os.environ.get("KIS_APP_KEY", "")
    app_secret = os.environ.get("KIS_APP_SECRET", "")
    symbol = os.environ.get("KIS_SYMBOL", "")
    date_text = os.environ.get("KIS_DATE", "")

    if not app_key or not app_secret:
        raise ValueError("KIS_APP_KEY and KIS_APP_SECRET must be configured as Actions secrets")
    if not re.fullmatch(r"\d{6}", symbol):
        raise ValueError("KIS_SYMBOL must be a six-digit domestic stock code")
    try:
        target_date = datetime.strptime(date_text, "%Y%m%d").date()
    except ValueError as exc:
        raise ValueError("KIS_DATE must use YYYYMMDD format") from exc

    today = datetime.now(ZoneInfo("Asia/Seoul")).date()
    if target_date > today or target_date < today - timedelta(days=365):
        raise ValueError("KIS_DATE must be a non-future date within the last year")

    return app_key, app_secret, symbol, target_date.strftime("%Y%m%d")


def _get_access_token(app_key: str, app_secret: str) -> str:
    body = json.dumps({
        "grant_type": "client_credentials",
        "appkey": app_key,
        "appsecret": app_secret,
    }).encode("utf-8")
    request = Request(
        BASE_URL + TOKEN_PATH,
        data=body,
        headers={"Content-Type": "application/json; charset=utf-8"},
        method="POST",
    )
    try:
        payload = _json_response(request)
    except HTTPError as exc:
        print(f"TOKEN_HTTP_FAILED status={exc.code}")
        raise SystemExit(1) from None
    except (URLError, TimeoutError, ValueError, json.JSONDecodeError):
        print("TOKEN_REQUEST_FAILED transport_or_response_error")
        raise SystemExit(1) from None

    token = payload.get("access_token")
    if not isinstance(token, str) or not token:
        print(f"TOKEN_REJECTED code={_safe_code(payload)}")
        raise SystemExit(1)
    return token


def _check_minute_data(app_key: str, app_secret: str, token: str, symbol: str, date_text: str) -> int:
    query = urlencode({
        "FID_COND_MRKT_DIV_CODE": "J",
        "FID_INPUT_ISCD": symbol,
        "FID_INPUT_HOUR_1": "153000",
        "FID_INPUT_DATE_1": date_text,
        "FID_PW_DATA_INCU_YN": "Y",
        "FID_FAKE_TICK_INCU_YN": "",
    })
    request = Request(
        f"{BASE_URL}{MINUTE_PATH}?{query}",
        headers={
            "authorization": f"Bearer {token}",
            "appkey": app_key,
            "appsecret": app_secret,
            "tr_id": MINUTE_TR_ID,
            "custtype": "P",
            "content-type": "application/json; charset=utf-8",
        },
        method="GET",
    )
    try:
        payload = _json_response(request)
    except HTTPError as exc:
        print(f"MINUTE_HTTP_FAILED status={exc.code}")
        raise SystemExit(1) from None
    except (URLError, TimeoutError, ValueError, json.JSONDecodeError):
        print("MINUTE_REQUEST_FAILED transport_or_response_error")
        raise SystemExit(1) from None

    if payload.get("rt_cd") != "0":
        print(f"MINUTE_QUERY_REJECTED code={_safe_code(payload)}")
        raise SystemExit(1)

    rows = payload.get("output2")
    if not isinstance(rows, list):
        rows = []
    return len(rows)


def main() -> int:
    try:
        app_key, app_secret, symbol, date_text = _validate_inputs()
        token = _get_access_token(app_key, app_secret)
        print("TOKEN_OK")
        count = _check_minute_data(app_key, app_secret, token, symbol, date_text)
        print(f"MINUTE_QUERY_OK symbol={symbol} date={date_text} bars={count}")
        if count == 0:
            print("No bars returned; check that the selected date was a KRX trading day.")
        return 0
    except ValueError as exc:
        # These validation messages contain no credential or account values.
        print(f"INPUT_ERROR: {exc}")
        return 2


if __name__ == "__main__":
    sys.exit(main())
