"""Cash-only OCI transport. The executor owns intents, authorization and recovery.

Never retry a POST. A transport error or incomplete acknowledgement has unknown
outcome. Querying the broker again is the executor's only recovery path.
"""
from contextlib import contextmanager
from datetime import date, datetime, timedelta
import json
from urllib.request import Request

from tools import swing_health as h, swing_penny_check as penny
from tools.swing_live_broker import NotSubmitted
from tools.swing_equity import inspect_equity, settlement_matches
from tools.swing_penny_check import check, request

SIDE = {'buy': penny.BUY, 'sell': penny.SELL}
FIRST_WAIT = 2      # seconds for each network step of a repeatable inquiry. A normal answer takes about 0.1.


def reference(branch, number):
    check(all(isinstance(x, str) and x.isascii() and x.isdigit() and len(x) <= 15
              for x in (branch, number)) and int(number) > 0, 'reference')
    return [branch, number]


def cancellations(rows):
    """Split off the separate rows KIS adds for cancel requests, as requested quantity per original order.

    In a real 2026-12-23 cancel neither row confirmed a quantity: the original dropped to nothing remaining and
    the new row, naming it in orgn_odno, repeated only the requested quantity.
    """
    orders, requests = [], {}
    for row in rows:
        if int(row.get('orgn_odno') or 0) and '취소' in row.get('sll_buy_dvsn_cd_name', ''):
            check(h.number(row['tot_ccld_qty']) == 0, 'cancel_row')
            key = int(row['orgn_odno']), row['sll_buy_dvsn_cd']
            requests[key] = requests.get(key, 0)+h.number(row['ord_qty'])-h.number(row['rjct_qty'])
        else:
            orders.append(row)
    known = {(int(row['odno']), row['sll_buy_dvsn_cd']) for row in orders}
    check(set(requests) <= known, 'cancel_without_order')
    return orders, requests


def ended(day):
    """Whether the day orders of this day have ended for certain, two minutes after the close like the final check."""
    now = datetime.now(h.KST)
    if day != now.date().isoformat():
        return day < now.date().isoformat()
    close = datetime.fromisoformat(f"{day}T{h.calendar_info(now)[1]['close']}:00+09:00")
    return now >= close+timedelta(minutes=2)


def daily_order(row, requested=0, day=None):
    """Use cumulative amounts, never infer fills from an acknowledgement."""
    check(row.get('excg_id_dvsn_cd', row.get('excg_id_dvsn_Cd')) == 'KRX', 'unexpected_venue')
    ref = reference(row['ord_gno_brno'], row['odno'])
    side = {v: k for k, v in SIDE.items()}[row['sll_buy_dvsn_cd']]
    # KIS documents cnc_cfrm_qty but a real 2026-12-23 response named it cncl_cfrm_qty.
    cancel_key = 'cncl_cfrm_qty' if 'cncl_cfrm_qty' in row else 'cnc_cfrm_qty'
    qty, limit, filled, amount, remaining, cancelled, rejected = (
        h.number(row[k]) for k in ('ord_qty', 'ord_unpr', 'tot_ccld_qty', 'tot_ccld_amt',
                                   'rmn_qty', cancel_key, 'rjct_qty'))
    # Shares that vanished from a finished order are withdrawn only if a cancel asked for at least that many.
    # After the close they expired. How KIS reports that has never been seen, so it needs no confirmed quantity either.
    # The balance is compared separately, so a fill reported late still shows up as a position mismatch.
    missing = qty-filled-remaining-cancelled-rejected
    check(qty > 0 and (missing == 0 or remaining == 0 and missing > 0
                       and (missing <= requested or day is not None and ended(day))), 'quantities')
    check((amount > 0) == (filled > 0), 'fill_amount')
    # No refused order has ever been seen here. Assumed: rjct_qty is the part the exchange refused after KIS had
    # accepted the order, it ends the order (nothing remains) and cncl_cfrm_qty does not repeat it. Anything else stops.
    check(not rejected or filled+rejected == qty, 'rejected_order')
    check(row['ord_dvsn_cd'] == '00' and limit > 0, 'non_limit_order')
    check((amount <= filled * limit if side == 'buy' else amount >= filled * limit), 'fill_price')
    stamp = row['ord_tmd']
    check(len(stamp) == 6 and datetime.strptime(stamp, '%H%M%S').strftime('%H%M%S') == stamp, 'time')
    return dict(ref=ref, side=side, qty=qty, limit=limit, filled=filled,
                amount=amount, remaining=remaining, rejected=rejected, time=stamp)


def daily_orders(get, ticker, day):
    stamp = date.fromisoformat(day).strftime('%Y%m%d')
    rows = get('inquire-daily-ccld', 'TTTC0081R', INQR_STRT_DT=stamp, INQR_END_DT=stamp,
                         SLL_BUY_DVSN_CD='00', INQR_DVSN='00', PDNO=ticker, CCLD_DVSN='00',
                         INQR_DVSN_3='00', ORD_GNO_BRNO='', ODNO='', INQR_DVSN_1='',
                         EXCG_ID_DVSN_CD='ALL', CTX_AREA_FK100='', CTX_AREA_NK100='')['output1']
    check(isinstance(rows, list) and all(r['pdno'] == ticker and r['ord_dt'] == stamp for r in rows),
          'daily_scope')
    rows, requested = cancellations(rows)
    orders = [daily_order(r, requested.get((int(r['odno']), r['sll_buy_dvsn_cd']), 0), day) for r in rows]
    check(len({int(o['ref'][1]) for o in orders}) == len(orders), 'ambiguous_order')
    return orders


class KisBroker:
    """Reuse the existing authenticated, pagination-rejecting client, not its dated order route."""

    authorize = None
    diagnosis = staticmethod(penny.diagnosis)

    def __init__(self, ticker):
        check(ticker == h.OCI, 'ticker')
        self.ticker = ticker
        self._api = penny.Broker()
        self.ids = self._api.ids
        self.day = datetime.now(h.KST).date()
        self._hurry = False
        client = self._api.client
        client._opener = self._limited(client._opener)

    def _limited(self, opener):
        def send(req, timeout):
            # An order keeps the full wait. Giving up on it early would leave more unknown outcomes.
            return opener(req, min(FIRST_WAIT, timeout) if self._hurry and req.get_method() == 'GET' else timeout)
        return send

    @contextmanager
    def hurry(self):
        """Give up early on a stalled connection. Only for an inquiry that the caller repeats with the full wait."""
        self._hurry = True
        try:
            yield
        finally:
            self._hurry = False

    def enable_watchdog(self):
        """Signal progress only when an actual request returns, never on a timer."""
        from tools.swing_session import watchdog
        fetch = self._api.client._get_json

        def monitored(request):
            try:
                return fetch(request)
            finally:
                try:
                    watchdog()
                except OSError:
                    # A notification failure must not hide a broker acknowledgement.
                    pass

        self._api.client._get_json = monitored

    def _account(self):
        check(h.inquiry_ids() == self.ids and self.ids, 'account_changed')

    def holdings(self):
        self._account()
        body = penny.request('inquire-balance', h.inquire_balance, self._api.client, self.ids)
        check(isinstance(body['output1'], list) and len(body['output2']) == 1, 'balance')
        check(h.number(body['output2'][0]['tot_loan_amt']) == 0, 'loans')
        rows = [r for r in body['output1'] if r['pdno'] == self.ticker]
        if not rows:
            return 0, 0
        check(len(rows) == 1 and h.number(rows[0]['loan_amt']) == 0, 'position')
        qty, free = (h.number(rows[0][key]) for key in ('hldg_qty', 'ord_psbl_qty'))
        check(free <= qty, 'sellable')
        return qty, free

    def funds(self, limit=None):
        self._account()
        data = inspect_equity(self._api.client, self.ticker, limit)
        self._account()
        check(settlement_matches(data), 'settlement')
        check(all(h.number(data[k]) == 0 for k in ('loans', 'credit', 'unpaid', 'cmaLoan')), 'debt')
        return data

    def _get_once(self, api, tr, **params):
        # Broker.get has its own retry. Reconciliation owns the retry for each snapshot.
        return penny.request(api, h.kis, self._api.client, 'trading/'+api, tr, dict(**self.ids, **params))

    def orders_once(self, day):
        # One GET per snapshot. The reconciliation caller owns any retry.
        self._account()
        return daily_orders(self._get_once, self.ticker, day)

    def orders(self, day):
        self._account()
        return daily_orders(self._api.get, self.ticker, day)

    def _validate(self, side, limit, qty):
        check(side in SIDE and type(qty) is int and qty > 0 and type(limit) is int and limit > 0
              and limit % h.tick(limit) == 0, 'limit_order')
        check(self.authorize is not None and self.authorize() is True, 'not_authorized')
        if side == 'buy':
            funds = self.funds(limit)
            check(qty * limit <= min(funds[k] for k in ('cash', 'nextCash', 'settlement', 'available', 'noMargin')),
                  'insufficient_cash')
            check(qty <= funds['maxQty'], 'quantity')
        else:
            check(qty <= self.holdings()[1], 'sellable')

    def submit(self, side, limit, qty):
        try:
            self._validate(side, limit, qty)
        except Exception as exc:
            raise NotSubmitted(type(exc).__name__) from None
        return self._post('order-cash', 'TTTC0012U' if side == 'buy' else 'TTTC0011U',
                          PDNO=self.ticker, SLL_TYPE='' if side == 'buy' else '01',
                          ORD_QTY=str(qty), ORD_UNPR=str(limit))

    def cancel(self, ref, side, qty):
        # A kill can withdraw a known resting buy. It cannot submit or amend.
        self._account()
        check(self.authorize is not None and side in SIDE and type(qty) is int and qty > 0, 'cancel')
        branch, number = reference(*ref)
        rows = self._api.get('inquire-psbl-rvsecncl', 'TTTC0084R', INQR_DVSN_1='1', INQR_DVSN_2='0',
                             CTX_AREA_FK100='', CTX_AREA_NK100='')['output']
        check(isinstance(rows, list), 'open_orders')
        found = [r for r in rows if r['pdno'] == self.ticker and r['odno'] == number
                 and r['ord_gno_brno'] == branch]
        check(len(found) == 1 and found[0]['sll_buy_dvsn_cd'] == SIDE[side]
              and found[0]['excg_id_dvsn_cd'] == 'KRX' and h.number(found[0]['psbl_qty']) == qty,
              'cancel_mismatch')
        return self._post('order-rvsecncl', 'TTTC0013U', KRX_FWDG_ORD_ORGNO=branch, ORGN_ODNO=number,
                          RVSE_CNCL_DVSN_CD='02', QTY_ALL_ORD_YN='Y', ORD_QTY=str(qty), ORD_UNPR='0')

    def _prepare(self, api, tr, fields):
        client = self._api.client
        data = dict(**self.ids, **fields, ORD_DVSN='00', EXCG_ID_DVSN_CD='KRX', CNDT_PRIC='')
        req = Request(h.BASE_URL + '/uapi/domestic-stock/v1/trading/' + api,
                      data=json.dumps(data).encode(), method='POST',
                      headers={'authorization': 'Bearer ' + client.ensure_token(), 'appkey': client.app_key,
                               'appsecret': client.app_secret, 'tr_id': tr, 'custtype': 'P',
                               'content-type': 'application/json; charset=utf-8'})
        self._account()
        check(self.day == datetime.now(h.KST).date(), 'day_changed')
        if api == 'order-cash':
            check(self.authorize is not None and self.authorize() is True, 'not_authorized')
        return req

    def _post(self, api, tr, **fields):
        try:
            req = self._prepare(api, tr, fields)
        except Exception as exc:
            raise NotSubmitted(type(exc).__name__) from None
        # Any exception from here on, including malformed acknowledgements, is ambiguous.
        result = request(api, self._api.client._get_json, req)
        if result.get('rt_cd') == '1' and h.broker_code(result.get('msg_cd')) != 'UNKNOWN':
            error = h.BrokerRejected(result['msg_cd'])
            error.operation = api
            raise error
        check(result.get('rt_cd') == '0', 'unknown_order_response')
        output = {k.lower(): v for k, v in result['output'].items()}
        return reference(output['krx_fwdg_ord_orgno'], output['odno'])
