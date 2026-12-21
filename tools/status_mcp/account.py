"""Domestic KIS account. Only OAuth and two fixed inquiry paths are reachable."""
from datetime import datetime
from decimal import Decimal
from threading import Lock
from time import monotonic
from urllib.parse import urlsplit

from tools import swing_health as h

BALANCE = "inquire-balance"
DAILY = "inquire-daily-ccld"
BASE = "https://openapi.koreainvestment.com:9443"
ALLOWED = {("POST", BASE + "/oauth2/tokenP"),
           ("GET", BASE + "/uapi/domestic-stock/v1/trading/" + BALANCE),
           ("GET", BASE + "/uapi/domestic-stock/v1/trading/" + DAILY)}
_lock = Lock()
_cached = None
_until = 0
_client = None


def num(value):
    if value is None or not str(value).strip():
        return None
    n = Decimal(str(value))
    if not n.is_finite():
        raise ValueError("number")
    return int(n) if n == int(n) else float(n)


def amounts(row, **fields):
    return {label: num(row.get(key)) for label, key in fields.items()}


def position(row):
    return dict(ticker=row["pdno"], name=row["prdt_name"], **amounts(
        row, quantity="hldg_qty", sellable="ord_psbl_qty", averageCost="pchs_avg_pric",
        price="prpr", value="evlu_amt", cost="pchs_amt", profit="evlu_pfls_amt",
        returnPct="evlu_pfls_rt"))


def order(row, day):
    if row["ord_dt"] != day:
        raise ValueError("date")
    return dict(ticker=row["pdno"], name=row.get("prdt_name"), orderTimeKST=row.get("ord_tmd"),
                side={"01": "sell", "02": "buy"}.get(row.get("sll_buy_dvsn_cd")),
                cancelled=row.get("cncl_yn"), **amounts(
                    row, ordered="ord_qty", limitPrice="ord_unpr", filled="tot_ccld_qty",
                    averageFillPrice="avg_prvs", fillAmount="tot_ccld_amt",
                    remaining="rmn_qty", rejected="rjct_qty"))


def collect(client, ids, day):
    opener = h.build_opener(h.ProxyHandler({}), h.NoRedirect())
    continuation = ""

    def send(req, timeout):
        nonlocal continuation
        target = urlsplit(req.full_url)._replace(query="").geturl()
        if (req.get_method(), target) not in ALLOWED:
            raise ValueError("unsupported path")
        if continuation:
            req.add_header("tr_cont", "N")
        response = opener.open(req, timeout=min(timeout, 5))
        continuation = response.headers.get("tr_cont", "").strip()
        return response

    client._opener = send
    client._request_interval = .35
    client.ensure_token()

    def pages(api, tr, **params):
        nonlocal continuation
        continuation = ""
        cursor = dict(CTX_AREA_FK100="", CTX_AREA_NK100="")
        rows = []
        for _ in range(10):
            body = h.kis(client, "trading/" + api, tr, {**ids, **params, **cursor})
            if not isinstance(body["output1"], list):
                raise ValueError("rows")
            rows.extend(body["output1"])
            if continuation in ("", "D", "E"):
                return rows, body.get("output2")
            if continuation not in ("F", "M"):
                raise ValueError("continuation")
            following = {k: body[k.lower()] for k in cursor}
            if cursor == following:
                raise ValueError("repeated cursor")
            cursor = following
        raise ValueError("incomplete")

    result = {"source": "KIS_REAL_KR", "currency": "KRW", "dayKST": day,
              "balance": None, "positions": None, "ordersToday": None, "missing": []}
    try:
        rows, summary = pages(BALANCE, "TTTC8434R", AFHR_FLPR_YN="N", OFL_YN="", INQR_DVSN="02",
                              UNPR_DVSN="01", FUND_STTL_ICLD_YN="N", FNCG_AMT_AUTO_RDPT_YN="N",
                              PRCS_DVSN="00")
        balance = amounts(summary[0], deposit="dnca_tot_amt", totalValue="tot_evlu_amt",
                          stockValue="scts_evlu_amt", purchaseCost="pchs_amt_smtl_amt",
                          valuationProfit="evlu_pfls_smtl_amt", loans="tot_loan_amt")
        if balance["totalValue"] is None:
            raise ValueError("summary")
        positions = [position(r) for r in rows]
        result.update(balance=balance, positions=[p for p in positions if p["quantity"] != 0])
    except Exception:
        result["missing"].append("balanceAndPositions")
    try:
        rows, _ = pages(DAILY, "TTTC0081R", INQR_STRT_DT=day, INQR_END_DT=day,
                        SLL_BUY_DVSN_CD="00", INQR_DVSN="00", PDNO="", CCLD_DVSN="00",
                        INQR_DVSN_3="00", ORD_GNO_BRNO="", ODNO="", INQR_DVSN_1="",
                        EXCG_ID_DVSN_CD="ALL")
        result["ordersToday"] = [order(r, day) for r in rows]
    except Exception:
        result["missing"].append("ordersToday")
    return result


def account():
    global _client, _cached, _until
    with _lock:
        now = datetime.now(h.KST)
        day = now.strftime("%Y%m%d")
        if _cached and _cached["dayKST"] == day and monotonic() < _until:
            return _cached
        try:
            ids = h.inquiry_ids()
            if not ids:
                raise ValueError("unconfigured")
            if _client is None:
                _client = h.minute_client()
            data = collect(_client, ids, day)
            if data["missing"]:
                _client = None
        except Exception:
            _client = None
            data = {"source": "KIS_REAL_KR", "dayKST": day, "missing": ["balanceAndPositions", "ordersToday"]}
        data["status"] = ("OK", "PARTIAL", "MISSING")[len(data["missing"])]
        data["startedAt"] = now.isoformat()
        data["completedAt"] = datetime.now(h.KST).isoformat()
        _cached, _until = data, monotonic() + 60
        return data
