"""Private, read-only KIS sizing input. Never emit the account or raw responses."""
import json
import sys

from tools import swing_health as health
from tools.watch_prices import token, KISHTTPError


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
    assets = health.kis(client, 'trading/inquire-account-balance', 'CTRP6548R', dict(
        **ids, INQR_DVSN_1='', BSPR_BF_DT_APLY_YN=''))['output2']
    result.update(net=number(totals['nass_amt']), nextCash=number(totals['nxdy_excc_amt']),
                  settlement=number(totals['prvs_rcdl_excc_amt']), loans=number(totals['tot_loan_amt']),
                  total=number(assets['tot_asst_amt']), credit=number(assets['crdt_fncg_amt']),
                  unpaid=number(assets['thdt_rcvb_amt']), cmaLoan=number(assets['cma_auto_loan_amt']))
    # KIS reports assets on a settlement basis. Accept only a fully reconciled,
    # flat cash account with a difference explained by today's buys, sells and fees.
    if result['total'] != result['equity']:
        expected = (result['cash'] + number(totals['thdt_sll_amt']) - number(totals['thdt_buy_amt'])
                    - number(totals['thdt_tlex_amt']))
        result['settledDifference'] = (result['stock'] == 0 and result['total'] == result['cash'] ==
                                       result['nextCash'] == number(assets['tot_dncl_amt']) and
                                       result['equity'] == result['net'] == result['settlement'] == expected)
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
                noMargin=number(power['nrcvb_buy_amt']), maxQty=number(power['nrcvb_buy_qty']))


if __name__ == '__main__':
    try:
        broker = health.minute_client()
        opener = health.build_opener(health.ProxyHandler({}), health.NoRedirect())
        broker._opener = lambda req, timeout: opener.open(req, timeout=min(5, timeout))
        token(broker)
        try:
            result = inspect_equity(broker, sys.argv[1])
        except KISHTTPError as error:
            if error.status != 500 or error.code != 'EGW00300':
                raise
            # Restart the entire read-only snapshot after a gateway failure.
            result = inspect_equity(broker, sys.argv[1])
        print(json.dumps(result))
    except Exception:
        raise SystemExit('inquiry unavailable') from None
