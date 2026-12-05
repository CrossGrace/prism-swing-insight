"""Collect read-only, completed KOSPI and KOSDAQ minute observations for V3."""
from __future__ import annotations

import json
import math
import re
from datetime import datetime, timedelta
from time import monotonic
from urllib.parse import urlencode
from urllib.request import Request
from zoneinfo import ZoneInfo

from swing_insight.kis_minutes import BASE_URL, KISMinuteClient

PATH = "/uapi/domestic-stock/v1/quotations/inquire-time-indexchartprice"
INDEX_CODES = {"KOSPI": "0001", "KOSDAQ": "1001"}
KST = ZoneInfo("Asia/Seoul")


def normalize(payload: dict, symbol: str, received_at: datetime) -> dict | None:
    if payload.get("rt_cd") != "0":
        raise ValueError(f"KIS_INDEX_QUERY_REJECTED_{symbol}")
    quote = payload.get("output1")
    if isinstance(quote, list):
        quote = quote[0] if quote else {}
    previous = float((quote or {}).get("prdy_nmix") or "nan")
    if not math.isfinite(previous) or previous <= 0:
        return None
    today = received_at.strftime("%Y%m%d")
    latest = None
    for row in payload.get("output2") or []:
        hour = row.get("stck_cntg_hour", "")
        if row.get("stck_bsop_date") != today or not re.fullmatch(r"(?:[01]\d|2[0-3])[0-5]\d00", hour):
            continue
        observed = datetime.strptime(today + hour, "%Y%m%d%H%M%S").replace(tzinfo=KST) + timedelta(minutes=1)
        if observed > received_at or (latest and observed <= latest[0]):
            continue
        close = float(row.get("bstp_nmix_prpr") or "nan")
        if math.isfinite(close) and close > 0:
            latest = (observed, close)
    if latest is None:
        return None
    observed, close = latest
    seen = received_at.isoformat(timespec="milliseconds")
    candle = observed.isoformat(timespec="seconds")
    return {"id": f"KIS:{symbol}:{candle}:{seen}", "series": f"{symbol}_MINUTE",
            "observedAt": candle, "availableAt": seen, "value": (close / previous - 1) * 100,
            "source": "KIS 업종 분봉 조회 FHKUP03500200"}


def collect(client: KISMinuteClient) -> dict:
    started = monotonic()
    token = client.ensure_token()
    rows = []
    for symbol, code in INDEX_CODES.items():
        query = urlencode({"FID_COND_MRKT_DIV_CODE": "U", "FID_ETC_CLS_CODE": "0",
                           "FID_INPUT_ISCD": code, "FID_INPUT_HOUR_1": "60", "FID_PW_DATA_INCU_YN": "N"})
        headers = {"authorization": f"Bearer {token}", "appkey": client.app_key,
                   "appsecret": client.app_secret, "tr_id": "FHKUP03500200", "custtype": "P"}
        payload = client._get_json(Request(f"{BASE_URL}{PATH}?{query}", headers=headers))
        result = normalize(payload, symbol, datetime.now(KST))
        if result is not None:
            rows.append(result)
    return {"receivedAt": datetime.now(KST).isoformat(timespec="milliseconds"), "rows": rows,
            "latencyMs": round((monotonic() - started) * 1000), "costUsd": None}


if __name__ == "__main__":
    print(json.dumps(collect(KISMinuteClient()), ensure_ascii=False))
