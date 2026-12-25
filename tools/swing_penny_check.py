"""Dated, cash-only KRX amendment check. No automatic retry of writes."""
from datetime import datetime
import json
import os
from pathlib import Path
import sys
import time
from urllib.request import Request

from swing_insight.kis_minutes import KISHTTPError
from tools import swing_health as h
from tools.watch_prices import token

DAY, CODE = '2026-12-22', '034830'
BUY, SELL = '02', '01'
ROOT = h.HOME.parent / 'prism-penny-order' / DAY
number = h.number


def check(condition, reason):
    if not condition:
        raise ValueError(reason)


def now():
    return datetime.now(h.KST)


def window(at):
    if at.date().isoformat()!=DAY:
        return False
    return DAY == '2026-12-22' and (9,0) <= (at.hour,at.minute) < (9,2)


def request(operation, fn, *args):
    # Keep request context off public health and never persist URLs or broker messages.
    try:
        return fn(*args)
    except Exception as exc:
        exc.operation = operation
        raise


def diagnosis(exc):
    data = dict(operation=getattr(exc, 'operation', 'local'))
    if isinstance(exc, KISHTTPError):
        data['httpStatus'] = exc.status
        data['brokerCode'] = h.broker_code(exc.code)
    elif isinstance(exc, h.BrokerRejected):
        data['brokerCode'] = exc.code
    return data


def limit_at(price, change):
    for _ in range(abs(change)):
        price += h.tick(price) if change > 0 else -h.tick(price-1)
    return price


def order_fields(venue, code, side, price, original=None, cancel=False):
    """Build a one-share request without credentials or I/O."""
    check((venue, code) in (('KRX', CODE), ('NXT', h.NXT)), 'route')
    if original:
        api,tr = 'order-rvsecncl','TTTC0013U'
        extra = dict(KRX_FWDG_ORD_ORGNO=original[0], ORGN_ODNO=original[1],
                     RVSE_CNCL_DVSN_CD='02' if cancel else '01', QTY_ALL_ORD_YN='Y')
    else:
        api,tr = 'order-cash','TTTC0012U' if side == BUY else 'TTTC0011U'
        extra = dict(PDNO=code,SLL_TYPE='' if side == BUY else '01')
    check(side in (BUY,SELL) and ((not cancel and price > 0) or (cancel and original and price==0)), 'limit')
    data = dict(**extra, ORD_DVSN='00',ORD_QTY='1',ORD_UNPR=str(price),
                EXCG_ID_DVSN_CD=venue,CNDT_PRIC='')
    return api, tr, data


class Broker:
    def __init__(self):
        self.ids = h.inquiry_ids()
        check(self.ids, 'account')
        self.client = h.minute_client()
        opener = h.build_opener(h.ProxyHandler({}), h.NoRedirect())
        self.client._opener = lambda req, timeout: opener.open(req, timeout=min(5, timeout))
        request('auth', token, self.client)
        self.client._request_interval = .35
        self.client._opener = self.checked_open(opener)

    @staticmethod
    def checked_open(opener):
        def send(req, timeout):
            response = opener.open(req, timeout=min(5,timeout))
            if req.get_method() == 'GET' and response.headers.get('tr_cont','').strip() in ('F','M'):
                if hasattr(req, 'more'):        # this caller reads the following pages
                    req.more = True
                    return response
                response.close()
                raise ValueError('pagination')
            return response
        return send

    def get(self, api, tr, **params):
        args = self.client, 'trading/'+api, tr, dict(**self.ids, **params)
        try:
            return request(api, h.kis, *args)
        except KISHTTPError as exc:
            if exc.status != 500 or exc.code != 'EGW00300':
                raise
            return request(api, h.kis, *args)

    def holdings(self):
        body = self.get('inquire-balance', 'TTTC8434R', AFHR_FLPR_YN='N', OFL_YN='', INQR_DVSN='02',
                        UNPR_DVSN='01', FUND_STTL_ICLD_YN='N', FNCG_AMT_AUTO_RDPT_YN='N', PRCS_DVSN='00',
                        CTX_AREA_FK100='', CTX_AREA_NK100='')
        pos = [r for r in body['output1'] if r['pdno'] == CODE and number(r['hldg_qty'])]
        check(len(pos) <= 1, 'ambiguous')
        if pos:
            check(number(pos[0]['loan_amt']) == 0 and number(pos[0]['ord_psbl_qty']) == 1, 'not_sellable')
        return (number(pos[0]['hldg_qty']) if pos else 0), body['output2'][0]

    def cash(self, limit):
        qty, bal = self.holdings()
        check(not qty and number(bal['tot_loan_amt']) == 0, 'position_or_loan')
        assets = self.get('inquire-account-balance','CTRP6548R',INQR_DVSN_1='',BSPR_BF_DT_APLY_YN='')['output2']
        check(not any(number(assets[k]) for k in ('thdt_rcvb_amt','crdt_fncg_amt','cma_auto_loan_amt')), 'debt')
        power = self.get('inquire-psbl-order','TTTC8908R',PDNO=CODE,ORD_UNPR=str(limit),ORD_DVSN='00',
                         CMA_EVLU_AMT_ICLD_YN='N',OVRS_ICLD_YN='N')['output']
        cash = min(number(bal[k]) for k in ('dnca_tot_amt','nxdy_excc_amt','prvs_rcdl_excc_amt'))
        check(min(cash, number(power['ord_psbl_cash']), number(power['nrcvb_buy_amt'])) >= limit*1.01
              and number(power['nrcvb_buy_qty']) >= 1, 'insufficient_cash')

    def prices(self, side):
        # Only refresh observations. Never replay an order or a correction.
        for attempt in range(5):
            try:
                return self.quote(side)
            except ValueError as exc:
                if str(exc) not in ('stale','book') or attempt==4:
                    raise
                time.sleep(1)

    def quote(self, side):
        params = dict(FID_COND_MRKT_DIV_CODE='J', FID_INPUT_ISCD=CODE)
        q = request('price', h.kis, self.client,'quotations/inquire-price','FHKST01010100',params)['output']
        book = request('book', h.kis, self.client,'quotations/inquire-asking-price-exp-ccn','FHKST01010200',params)
        check(q['stck_shrn_iscd'] == book['output2']['stck_shrn_iscd'] == CODE and
              q['temp_stop_yn'] == q['mang_issu_cls_code'] == 'N' and q['mrkt_warn_cls_code'] == '00', 'restricted')
        top = book['output1']
        stamp = datetime.strptime(DAY+top['aspr_acpt_hour'], '%Y-%m-%d%H%M%S').replace(tzinfo=h.KST)
        age=(now()-stamp).total_seconds()
        print('quote_age_seconds',round(age,1),flush=True)
        check(-2 <= age <= 15 and stamp.hour >= 9, 'stale')
        price = number(q['stck_prpr'])
        check(10 < price < 2000 and number(q['aspr_unit']) == h.tick(price), 'price')
        first, last = [limit_at(price,n) for n in ((-10,3) if side == BUY else (10,-3))]
        check(number(q['stck_llam']) <= min(first,last) <= max(first,last) <= number(q['stck_mxpr']), 'band')
        bid, ask = number(top['bidp1']), number(top['askp1'])
        check(0 < bid < ask and (first < ask if side == BUY else first > bid), 'book')
        return first, last

    def opened(self):
        rows = self.get('inquire-psbl-rvsecncl','TTTC0084R',INQR_DVSN_1='1',INQR_DVSN_2='0',
                        CTX_AREA_FK100='',CTX_AREA_NK100='')['output']
        check(isinstance(rows,list), 'open_orders')
        return [r for r in rows if r['pdno'] == CODE and number(r['psbl_qty'])]

    def daily(self):
        day = DAY.replace('-','')
        rows = self.get('inquire-daily-ccld','TTTC0081R',INQR_STRT_DT=day,INQR_END_DT=day,
                        SLL_BUY_DVSN_CD='00',INQR_DVSN='00',PDNO=CODE,CCLD_DVSN='00',INQR_DVSN_3='00',
                        ORD_GNO_BRNO='',ODNO='',INQR_DVSN_1='',EXCG_ID_DVSN_CD='ALL',
                        CTX_AREA_FK100='',CTX_AREA_NK100='')['output1']
        check(isinstance(rows,list), 'daily')
        return [r for r in rows if r['pdno'] == CODE and r['ord_dt'] == day]

    def write(self, side, price, original=None, cancel=False):
        check(window(now()) or (cancel and now().date().isoformat() == DAY), 'window')
        api, tr, fields = order_fields('KRX', CODE, side, price, original, cancel)
        data = dict(**self.ids, **fields)
        c = self.client
        req = Request(h.BASE_URL+'/uapi/domestic-stock/v1/trading/'+api,
                      data=json.dumps(data).encode(),method='POST',
                      headers={'authorization':'Bearer '+c.ensure_token(),'appkey':c.app_key,
                               'appsecret':c.app_secret,'tr_id':tr,'custtype':'P',
                               'content-type':'application/json; charset=utf-8'})
        result = request(api, c._get_json, req)
        check(result.get('rt_cd') in ('0','1'), 'unknown_order_response')
        if result['rt_cd']=='1':
            error = h.BrokerRejected(result.get('msg_cd'))
            error.operation = api
            raise error
        output = {k.lower():v for k,v in result['output'].items()}
        ref = output['krx_fwdg_ord_orgno'], output['odno']
        check(all(str(v).isdigit() for v in ref) and int(ref[1])>0, 'order_reference')
        return ref


def open_ref(api, side, refs):
    rows = [r for r in api.opened() if r['odno'] in refs]
    if not rows:
        return None
    check(len(rows)==1 and rows[0]['sll_buy_dvsn_cd']==side and number(rows[0]['psbl_qty'])==1,
          'open_mismatch')
    return refs[rows[0]['odno']]


def leg(api, side, record):
    amended = confirmed = uncertain = False
    first, last = api.prices(side)
    if side == BUY:
        api.cash(last)
    else:
        check(api.holdings()[0]==1, 'position_changed')
    refs = {}
    def write(kind, price, original=None):
        nonlocal amended, uncertain
        record(kind+'_intent', side=side, price=price)
        uncertain = True
        try:
            ref = api.write(side, price, original, kind=='cancel')
        except h.BrokerRejected:
            # A definitive rejection leaves the prior accepted order eligible for cleanup.
            uncertain = False
            raise
        refs[ref[1]] = ref
        if kind=='amend':
            amended=True
        record(kind+'_accepted', side=side, price=price, order=ref[1])
        uncertain = False
    def fill():
        nonlocal confirmed
        rows = [r for r in api.daily() if r['odno'] in refs and r['sll_buy_dvsn_cd']==side
                and number(r['tot_ccld_qty'])==1]
        if not rows:
            return False
        check(api.holdings()[0] == (1 if side==BUY else 0), 'fill_mismatch')
        confirmed=True
        record('confirmed',side=side,amended=amended,amount=number(rows[-1]['tot_ccld_amt']))
        return True
    try:
        write('submit',first)
        original = open_ref(api,side,refs)
        if original:
            write('amend',last,original)
        elif not fill():
            # An empty open-order view alone never means a fill.
            original = open_ref(api,side,refs)
            if original:
                write('amend',last,original)
        else:
            return True
        if fill():
            return True
    finally:
        # A lost amendment response can invalidate the original reference.
        if refs and not confirmed and not uncertain:
            live = open_ref(api,side,refs)
            if live:
                write('cancel',0,live)
    check(not open_ref(api,side,refs),'still_open')
    if fill():
        return True
    check(any(r['odno'] in refs and r['sll_buy_dvsn_cd']==side and number(r['rmn_qty'])==0
              and r.get('cncl_yn')=='Y' for r in api.daily()),'unverified_cancel')
    return False


def run(api, record):
    check(not api.opened() and not api.daily(), 'existing_order')
    check(window(now()), 'window')
    if not leg(api, BUY, record):
        check(api.holdings()[0]==0, 'unconfirmed_buy')
        return 'BUY_UNFILLED'
    if not leg(api, SELL, record):
        return 'SELL_UNFILLED_REVIEW'
    check(not api.opened() and api.holdings()[0]==0, 'not_flat')
    return 'ROUND_TRIP_CONFIRMED'


def main():
    os.umask(0o077)
    at=now()
    check(sys.argv[1:]==['--cash-one-share',DAY,CODE], 'not_armed')
    check(at.date().isoformat()==DAY and (8,58) <= (at.hour,at.minute) < (9,1), 'date')
    _,session=h.calendar(at)
    check(session and session['date']==DAY and session['open']=='09:00','session')
    ROOT.mkdir(mode=0o700,parents=True,exist_ok=True)
    # A completed, partial or interrupted attempt cannot be dispatched again.
    ledger=ROOT/'events.jsonl'
    with ledger.open('x') as log:
        amendments=set()
        last_write = dict(lastWrite='NONE')
        def record(state, **data):
            if state=='amend_accepted':
                amendments.add(data['side'])
            log.write(json.dumps(dict(state=state,at=now().isoformat(),**data))+'\n')
            log.flush()
            os.fsync(log.fileno())
            if state.endswith(('_intent','_accepted')):
                last_write.update(lastWrite=state, side=data['side'])
        record('claimed')
        try:
            api=Broker()
            opening=at.replace(hour=9,minute=0,second=3,microsecond=0)
            time.sleep(max(0,(opening-now()).total_seconds()))
            result=run(api,record)
            if result=='ROUND_TRIP_CONFIRMED' and amendments!={BUY,SELL}:
                result='ROUND_TRIP_EARLY_FILL'
        except Exception as exc:
            import traceback
            record('REVIEW_REQUIRED',error=type(exc).__name__, **last_write, **diagnosis(exc),
                   locations=[f.lineno for f in traceback.extract_tb(exc.__traceback__)])
            raise SystemExit('Review the private order ledger. Do not repeat.') from None
        record(result)
        print(DAY,CODE,result)
        return int(result!='ROUND_TRIP_CONFIRMED')


if __name__=='__main__':
    sys.exit(main())
