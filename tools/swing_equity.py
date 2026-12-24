"""Private, read-only KIS sizing input. Never emit the account or raw responses."""
from decimal import Decimal
import json
import re
import sys

from tools import swing_health as health
from tools.watch_prices import token, KISHTTPError


def settlement_matches(money):
    """Require independent cash and position totals, even if the two net movements cancel."""
    proof = money.get('settlementProof')
    amounts = ('cash', 'nextCash', 'settlement', 'stock')
    return (isinstance(proof, dict)
            and all(type(money[k]) is int and 0 <= money[k] < 10**15
                    for k in (*amounts, 'net', 'equity', 'total'))
            and all(type(proof.get(k)) is int and proof[k] == money[k] for k in amounts)
            and money['total'] == money['cash'] + money['stock']
            and money['net'] == money['equity'] == money['settlement'] + money['stock'] > 0)


def domestic_total(total, cash, stock, overseas):
    """KIS adds overseas stock to the asset total, but it can neither fund nor settle a domestic order.

    Remove it only when it explains the whole difference. Any other gap stays and blocks spending.
    """
    if not isinstance(overseas, str) or not re.fullmatch(r'[0-9]{1,15}(\.[0-9]{1,6})?', overseas):
        raise ValueError('overseas')
    gap = total - cash - stock
    # The total is in whole won. The overseas valuation can carry decimals.
    return total - gap if Decimal(overseas) and gap > 0 and abs(gap - Decimal(overseas)) < 1 else total


def inspect_equity(client, ticker, limit=None):
    # Keep the mark for valuation. Only the buying-power inquiry uses the bid limit.
    if limit is not None and (type(limit) is not int or limit <= 0 or limit % health.tick(limit)):
        raise ValueError('limit')
    if ticker not in ('010060', '005850', '005930'):
        raise ValueError('ticker')
    ids = health.inquiry_ids()
    if not ids:
        raise ValueError('configuration')
    balance = health.inquire_balance(client, ids)
    if not isinstance(balance['output1'], list) or not isinstance(balance['output2'], list) or len(balance['output2']) != 1:
        raise ValueError('balance')
    totals = balance['output2'][0]
    number = health.number
    result = dict(equity=number(totals['tot_evlu_amt']), cash=number(totals['dnca_tot_amt']),
                  stock=number(totals['scts_evlu_amt']))
    assets = health.kis(client, 'trading/inquire-account-balance', 'CTRP6548R', dict(
        **ids, INQR_DVSN_1='', BSPR_BF_DT_APLY_YN=''))['output2']
    result.update(net=number(totals['nass_amt']), nextCash=number(totals['nxdy_excc_amt']),
                  settlement=number(totals['prvs_rcdl_excc_amt']), loans=number(totals['tot_loan_amt']),
                  total=domestic_total(number(assets['tot_asst_amt']), result['cash'], result['stock'],
                                       assets.get('ovrs_stck_evlu_amt1', '0')),
                  credit=number(assets['crdt_fncg_amt']),
                  unpaid=number(assets['thdt_rcvb_amt']), cmaLoan=number(assets['cma_auto_loan_amt']))
    # Cross-check the second inquiry against each settlement day and the individual positions.
    # Keep the underlying transactions and costs private to this process.
    def after_trades(before, prefix):
        return (before + number(totals[prefix+'_sll_amt']) - number(totals[prefix+'_buy_amt'])
                - number(totals[prefix+'_tlex_amt']))

    deposit = number(assets['tot_dncl_amt'])
    following = after_trades(deposit, 'bfdy')
    proof = dict(cash=deposit, nextCash=following, settlement=after_trades(following, 'thdt'),
                 stock=sum(number(row['evlu_amt']) for row in balance['output1']))
    result['settlementProof'] = proof
    if not settlement_matches(result):
        result['settlementProof'] = None
    result['settledDifference'] = result['total'] != result['equity'] and result['settlementProof'] is not None
    quote = health.kis(client, 'quotations/inquire-price', 'FHKST01010100',
                       dict(FID_COND_MRKT_DIV_CODE='J', FID_INPUT_ISCD=ticker))['output']
    if quote['stck_shrn_iscd'] != ticker or quote['temp_stop_yn'] != 'N':
        raise ValueError('quote')
    price = number(quote['stck_prpr'])
    if not price:
        raise ValueError('price')
    power = health.kis(client, 'trading/inquire-psbl-order', 'TTTC8908R', dict(
        **ids, PDNO=ticker, ORD_UNPR=str(price if limit is None else limit), ORD_DVSN='00',
        CMA_EVLU_AMT_ICLD_YN='N', OVRS_ICLD_YN='N'))['output']
    if quote.get('stck_llam'):
        result['lower'] = number(quote['stck_llam'])      # The executor never sells below today's lower price limit.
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
