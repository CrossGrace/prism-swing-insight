"""Read-only KIS minute-chart client for isolated historical research.

This client requests one OAuth token per run and uses only the public quote
endpoint. It never reads account balances or submits orders.
"""
from __future__ import annotations

import json
import os
import re
import time
from datetime import date, datetime, timedelta
from http.client import HTTPException
from urllib.error import HTTPError, URLError
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from zoneinfo import ZoneInfo
from typing import Any, Callable

from swing_insight.minute_simulator import MinuteBar, normalize_minute_session


BASE_URL = "https://openapi.koreainvestment.com:9443"
TOKEN_PATH = "/oauth2/tokenP"
MINUTE_PATH = "/uapi/domestic-stock/v1/quotations/inquire-time-dailychartprice"
MINUTE_TR_ID = "FHKST03010230"
PAGE_SIZE = 120
MAX_PAGES = 10
REQUEST_INTERVAL_SECONDS = 1.1
RATE_LIMIT_WAIT_SECONDS = 61
MAX_RATE_LIMIT_RETRIES = 2
TIMEOUT_SECONDS = 20


def _safe_code(payload: Any) -> str:
    if not isinstance(payload, dict):
        return "UNKNOWN"
    for key in ("msg_cd", "error_code"):
        value = payload.get(key)
        if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_-]{1,32}", value):
            return value
    return "UNKNOWN"


class KISHTTPError(ValueError):
    def __init__(self, status: int, code: str) -> None:
        self.status = status
        self.code = code
        super().__init__(f"KIS_HTTP_FAILED_{status}_{code}")


def _json_body(request: Request, opener: Callable[..., Any]) -> dict[str, Any]:
    try:
        with opener(request, timeout=TIMEOUT_SECONDS) as response:
            raw = response.read()
    except HTTPError as exc:
        with exc:
            try:
                code = _safe_code(json.loads(exc.read(4096)))
            except (OSError, ValueError, HTTPException):
                code = "UNKNOWN"
        raise KISHTTPError(exc.code, code) from None
    except (URLError, TimeoutError, OSError, HTTPException):     # HTTPException: the body was cut
        raise ValueError("KIS_TRANSPORT_FAILED") from None
    try:
        payload = json.loads(raw.decode("utf-8"))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise ValueError("KIS_INVALID_JSON_RESPONSE") from None
    if not isinstance(payload, dict):
        raise ValueError("KIS_INVALID_RESPONSE_SHAPE")
    return payload


class KISMinuteClient:
    """Small sequential client; access tokens and secrets stay in memory."""

    def __init__(self, *, app_key: str | None = None, app_secret: str | None = None,
                 access_token: str | None = None, opener: Callable[..., Any] | None = None,
                 sleeper: Callable[[float], None] = time.sleep,
                 clock: Callable[[], float] = time.monotonic,
                 request_interval: float = REQUEST_INTERVAL_SECONDS) -> None:
        self.app_key = app_key if app_key is not None else os.environ.get("KIS_APP_KEY", "")
        self.app_secret = app_secret if app_secret is not None else os.environ.get("KIS_APP_SECRET", "")
        self.token = access_token if access_token is not None else os.environ.get("KIS_ACCESS_TOKEN", "")
        self.token = self.token.strip()
        self._opener = opener or urlopen
        self._sleep = sleeper
        self._clock = clock
        self._request_interval = request_interval
        self._last_request_at: float | None = None
        self.minute_page_calls = 0

    def _throttle(self) -> None:
        now = self._clock()
        if self._last_request_at is not None:
            wait = self._request_interval - (now - self._last_request_at)
            if wait > 0:
                self._sleep(wait)
        self._last_request_at = self._clock()

    def _get_json(self, request: Request) -> dict[str, Any]:
        self._throttle()
        return _json_body(request, self._opener)

    def ensure_token(self) -> str:
        if not self.app_key or not self.app_secret:
            raise ValueError("KIS_APP_KEY_AND_SECRET_REQUIRED")
        if self.token:
            return self.token
        body = json.dumps({
            "grant_type": "client_credentials",
            "appkey": self.app_key,
            "appsecret": self.app_secret,
        }).encode("utf-8")
        request = Request(
            BASE_URL + TOKEN_PATH,
            data=body,
            headers={"Content-Type": "application/json; charset=utf-8"},
            method="POST",
        )
        payload = self._get_json(request)
        token = payload.get("access_token")
        if not isinstance(token, str) or not token.strip():
            raise ValueError(f"KIS_TOKEN_REJECTED_{_safe_code(payload)}")
        self.token = token.strip()
        return self.token

    def _minute_page(self, symbol: str, date_text: str, cursor: str) -> dict[str, Any]:
        query = urlencode({
            "FID_COND_MRKT_DIV_CODE": "J",
            "FID_INPUT_ISCD": symbol,
            "FID_INPUT_HOUR_1": cursor,
            "FID_INPUT_DATE_1": date_text,
            "FID_PW_DATA_INCU_YN": "N",
            "FID_FAKE_TICK_INCU_YN": "",
        })
        request = Request(
            f"{BASE_URL}{MINUTE_PATH}?{query}",
            headers={
                "authorization": f"Bearer {self.token}",
                "appkey": self.app_key,
                "appsecret": self.app_secret,
                "tr_id": MINUTE_TR_ID,
                "custtype": "P",
                "content-type": "application/json; charset=utf-8",
            },
            method="GET",
        )
        for attempt in range(MAX_RATE_LIMIT_RETRIES + 1):
            self.minute_page_calls += 1
            try:
                payload = self._get_json(request)
            except KISHTTPError as exc:
                rate_limited = exc.code == "EGW00201" or exc.status == 429
                transient = exc.status in {500, 502, 503, 504}
                if attempt == MAX_RATE_LIMIT_RETRIES or not (rate_limited or transient):
                    raise ValueError(f"{exc}_CURSOR_{cursor}") from None
                self._sleep(RATE_LIMIT_WAIT_SECONDS if rate_limited else 2 ** (attempt + 1))
                continue
            if payload.get("rt_cd") == "0":
                return payload
            code = _safe_code(payload)
            if code == "EGW00201" and attempt < MAX_RATE_LIMIT_RETRIES:
                self._sleep(RATE_LIMIT_WAIT_SECONDS)
                continue
            raise ValueError(f"KIS_MINUTE_QUERY_REJECTED_{code}")
        raise ValueError("KIS_MINUTE_QUERY_RETRY_EXHAUSTED")

    def fetch_session_minute_bars(
        self, symbol: str, target_date: str, *, opening: str = "090000",
        closing: str = "153000", strict_coverage: bool = False, allow_partial: bool = False,
    ) -> list[MinuteBar]:
        """Fetch and validate all available regular-session bars for one date."""
        if not re.fullmatch(r"\d{6}", symbol or ""):
            raise ValueError("KIS_SYMBOL_MUST_BE_SIX_DIGITS")
        try:
            session_date = date.fromisoformat(target_date)
        except (TypeError, ValueError):
            raise ValueError("KIS_DATE_MUST_BE_YYYY_MM_DD") from None
        today = datetime.now(ZoneInfo("Asia/Seoul")).date()
        if session_date > today or session_date < today - timedelta(days=365):
            raise ValueError("KIS_DATE_OUTSIDE_SUPPORTED_ONE_YEAR_WINDOW")
        if not self.token:
            self.ensure_token()

        date_text = session_date.strftime("%Y%m%d")
        cursor = closing
        all_rows: list[dict[str, Any]] = []
        finished = False
        for _ in range(MAX_PAGES):
            payload = self._minute_page(symbol, date_text, cursor)
            rows = payload.get("output2")
            if not isinstance(rows, list):
                raise ValueError("KIS_MINUTE_OUTPUT2_MISSING")
            if not rows:
                finished = True
                break
            all_rows.extend(rows)
            times = [
                row.get("stck_cntg_hour") for row in rows
                if isinstance(row, dict)
                and isinstance(row.get("stck_cntg_hour"), str)
                and re.fullmatch(r"\d{6}", row["stck_cntg_hour"])
            ]
            if not times:
                raise ValueError("KIS_MINUTE_PAGE_HAS_NO_VALID_TIMES")
            min_time = min(times)
            if min_time <= opening or len(rows) < PAGE_SIZE:
                finished = True
                break
            if min_time >= cursor:
                raise ValueError("KIS_MINUTE_PAGINATION_DID_NOT_ADVANCE")
            cursor = min_time
        if not finished:
            raise ValueError("KIS_MINUTE_PAGE_LIMIT_EXCEEDED")

        normalized_rows: list[dict[str, Any]] = []
        for row in all_rows:
            if not isinstance(row, dict):
                raise ValueError("KIS_MINUTE_INVALID_ROW")
            row_date = row.get("stck_bsop_date", date_text)
            row_time = row.get("stck_cntg_hour")
            if row_date != date_text:
                raise ValueError("KIS_MINUTE_RESPONSE_DATE_MISMATCH")
            normalized_rows.append({
                "date": session_date.isoformat(),
                "time": row_time,
                "open": row.get("stck_oprc"),
                "high": row.get("stck_hgpr"),
                "low": row.get("stck_lwpr"),
                "close": row.get("stck_prpr"),
                "volume": row.get("cntg_vol"),
            })
        return normalize_minute_session(
            normalized_rows, session_date.isoformat(), opening=opening, closing=closing,
            strict_coverage=strict_coverage, allow_partial_session=allow_partial,
        )
