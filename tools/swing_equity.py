"""Private, read-only KIS sizing input. Never emit the account or raw responses."""
import json
import sys

from tools import swing_health as health


def inspect_equity(client, ticker):
    if ticker not in ('010060', '005850', '005930'):
        raise ValueError('ticker')
    ids = health.inquiry_ids()
    if not ids:
        raise ValueError('configuration')
    totals = health.inquire_balance(client, ids)['output2'][0]
    number = health.number
    result = dict(equity=number(totals['tot_evlu_amt']), cash=number(totals['dnca_tot_amt']),
                  stock=number(totals['scts_evlu_amt']))
    quote = health.kis(client, 'quotations/inquire-price', 'FHKST01010100',
                       dict(FID_COND_MRKT_DIV_CODE='J', FID_INPUT_ISCD=ticker))['output']
    if quote['stck_shrn_iscd'] != ticker or quote['temp_stop_yn'] != 'N':
        raise ValueError('quote')
    price = number(quote['stck_prpr'])
    if not price:
        raise ValueError('price')
    power = health.kis(client, 'trading/inquire-psbl-order', 'TTTC8908R', dict(
        **ids, PDNO=ticker, ORD_UNPR=str(price), ORD_DVSN='00',
        CMA_EVLU_AMT_ICLD_YN='N', OVRS_ICLD_YN='N'))['output']
    return dict(result, price=price, available=number(power['ord_psbl_cash']),
                maxQty=number(power['nrcvb_buy_qty']))


if __name__ == '__main__':
    try:
        broker = health.minute_client()
        opener = health.build_opener(health.ProxyHandler({}), health.NoRedirect())
        broker._opener = lambda req, timeout: opener.open(req, timeout=min(5, timeout))
        print(json.dumps(inspect_equity(broker, sys.argv[1])))
    except Exception:
        raise SystemExit('inquiry unavailable') from None
