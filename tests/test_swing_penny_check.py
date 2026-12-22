from datetime import datetime

import pytest

from tools import swing_penny_check as p


@pytest.fixture(autouse=True)
def opening(monkeypatch):
    monkeypatch.setattr(p,'now',lambda:datetime.fromisoformat('2026-12-22T09:00:03+09:00'))


class Fake:
    def __init__(self, fills=('02','01')):
        self.fills = fills
        self.qty = 0
        self.rows = []
        self.pending = []
        self.sent = []

    def prices(self, side):
        return (970,983) if side == p.BUY else (990,977)

    def holdings(self):
        return self.qty, {}

    def cash(self, limit):
        p.check(self.qty==0 and limit==983, 'cash')

    def opened(self):
        return self.pending

    def daily(self):
        return self.rows

    def write(self,side,price,original=None,cancel=False):
        self.sent.append((side,price,original,cancel))
        if original:
            assert original[1]==self.pending[0]['odno']
        ref = '00001',str(len(self.sent))
        self.pending = []
        if cancel:
            self.rows.append(dict(odno=original[1],sll_buy_dvsn_cd=side,tot_ccld_qty='0',cncl_yn='Y',rmn_qty='0'))
        else:
            if original and side in self.fills:
                self.qty += 1 if side==p.BUY else -1
                self.rows.append(dict(odno=ref[1],sll_buy_dvsn_cd=side,tot_ccld_qty='1',tot_ccld_amt=str(price)))
            else:
                self.pending=[dict(odno=ref[1],sll_buy_dvsn_cd=side,psbl_qty='1')]
        return ref


def ignore(*args,**kwargs):
    pass


def test_round_trip():
    api=Fake()
    assert p.run(api,ignore)=='ROUND_TRIP_CONFIRMED'
    assert api.sent==[('02',970,None,False),('02',983,('00001','1'),False),
                      ('01',990,None,False),('01',977,('00001','3'),False)]
    assert api.qty==0 and not api.pending


@pytest.mark.parametrize('fills,expected,held',[((),'BUY_UNFILLED',0),(('02',),'SELL_UNFILLED_REVIEW',1)])
def test_unfilled_is_cancelled_without_new_order(fills,expected,held):
    api=Fake(fills)
    assert p.run(api,ignore)==expected
    assert api.sent[-1][-1] and not api.pending and api.qty==held
    if not held:
        assert all(x[0]=='02' for x in api.sent)


def test_blocked_prior_activity_and_wrong_day(monkeypatch):
    api=Fake()
    api.qty=1
    with pytest.raises(ValueError): p.run(api,ignore)
    api.qty=0
    api.pending=[{}]
    with pytest.raises(ValueError): p.run(api,ignore)
    api.pending=[]
    monkeypatch.setattr(p,'now',lambda:datetime.fromisoformat('2026-12-23T09:00:03+09:00'))
    with pytest.raises(ValueError): p.run(api,ignore)
    assert not api.sent


def test_timeout_never_repeats(monkeypatch,tmp_path):
    api=Fake()
    def fail(*args):
        api.sent.append(args)
        raise TimeoutError()
    monkeypatch.setattr(api,'write',fail)
    monkeypatch.setattr(p,'Broker',lambda:api)
    monkeypatch.setattr(p,'ROOT',tmp_path)
    monkeypatch.setattr(p.h,'calendar',lambda at:(None,{'date':p.DAY,'open':'09:00'}))
    monkeypatch.setattr(p.sys,'argv',['worker','--cash-one-share',p.DAY,p.CODE])
    with pytest.raises(SystemExit): p.main()
    with pytest.raises(FileExistsError): p.main()
    assert len(api.sent)==1
    assert 'REVIEW_REQUIRED' in (tmp_path/'events.jsonl').read_text()


def test_ticks():
    assert [p.limit_at(980,k) for k in (-10,3,10,-3)]==[970,983,990,977]
    assert p.limit_at(1999,3)==2010
    assert p.limit_at(2000,-3)==1997


def test_cash_does_not_use_margin(monkeypatch):
    api=object.__new__(p.Broker)
    cash=dict(dnca_tot_amt='200000',nxdy_excc_amt='200000',prvs_rcdl_excc_amt='200000',tot_loan_amt='0')
    debt=dict(thdt_rcvb_amt='0',crdt_fncg_amt='0',cma_auto_loan_amt='0')
    power=dict(ord_psbl_cash='200000',nrcvb_buy_amt='199000',nrcvb_buy_qty='100',max_buy_qty='999')
    monkeypatch.setattr(api,'holdings',lambda:(0,cash))
    monkeypatch.setattr(api,'get',lambda path,tr,**kw:dict(output=power,output2=debt))
    api.cash(983)
    for obj,key,value in [(cash,'prvs_rcdl_excc_amt','0'),(debt,'crdt_fncg_amt','1'),
                          (debt,'thdt_rcvb_amt','1'),(power,'nrcvb_buy_amt','0'),(power,'nrcvb_buy_qty','0')]:
        old=obj[key]
        obj[key]=value
        with pytest.raises(ValueError): api.cash(983)
        obj[key]=old


def test_order_schema_is_fixed_and_cannot_send_outside_window(monkeypatch):
    import json
    from types import SimpleNamespace
    sent=[]
    def capture(req):
        sent.append((req.get_header('Tr_id'),json.loads(req.data)))
        return dict(rt_cd='0',output=dict(KRX_FWDG_ORD_ORGNO='001',ODNO='123'))
    api=object.__new__(p.Broker)
    api.ids={}
    api.client=SimpleNamespace(ensure_token=lambda:'test', app_key='test',app_secret='test',_get_json=capture)
    ref=api.write(p.BUY,970)
    api.write(p.BUY,983,ref)
    api.write(p.SELL,990)
    api.write(p.SELL,0,ref,True)
    assert [tr for tr,_ in sent]==['TTTC0012U','TTTC0013U','TTTC0011U','TTTC0013U']
    assert all(x['ORD_QTY']=='1' and x['EXCG_ID_DVSN_CD']=='KRX' and x['ORD_DVSN']=='00' for _,x in sent)
    assert sent[0][1]['PDNO']==sent[2][1]['PDNO']=='034830'
    assert sent[1][1]['RVSE_CNCL_DVSN_CD']=='01' and sent[3][1]['RVSE_CNCL_DVSN_CD']=='02'
    monkeypatch.setattr(p,'now',lambda:datetime.fromisoformat('2026-12-22T09:05:00+09:00'))
    with pytest.raises(ValueError): api.write(p.BUY,970)
    assert len(sent)==4


def test_one_way_claim_survives_success(monkeypatch,tmp_path):
    api=Fake()
    monkeypatch.setattr(p,'Broker',lambda:api)
    monkeypatch.setattr(p,'ROOT',tmp_path)
    monkeypatch.setattr(p.h,'calendar',lambda at:(None,{'date':p.DAY,'open':'09:00'}))
    monkeypatch.setattr(p.sys,'argv',['worker','--cash-one-share',p.DAY,p.CODE])
    assert p.main()==0
    with pytest.raises(FileExistsError): p.main()
    assert len(api.sent)==4


def test_stale_price_rereads_never_submit(monkeypatch):
    api=object.__new__(p.Broker)
    calls=[]
    def observe(side):
        calls.append(side)
        if len(calls)==1: raise ValueError('stale')
        return 982,995
    monkeypatch.setattr(p.time,'sleep',lambda _:None)
    monkeypatch.setattr(api,'quote',observe)
    assert api.prices(p.BUY)==(982,995)
    assert len(calls)==2


@pytest.mark.parametrize('fill', [False, True])
def test_nxt_limit_lifecycle_offline(fill):
    requests = []
    class Fixture(Fake):
        def prices(self, side):
            return (2750,2815) if side == p.BUY else (2870,2805)

        def cash(self, limit):
            assert self.qty == 0 and limit == 2815

        def write(self, side, price, original=None, cancel=False):
            requests.append(p.order_fields('NXT', '424870', side, price, original, cancel))
            return super().write(side, price, original, cancel)

    api = Fixture((p.BUY,p.SELL) if fill else ())
    assert p.run(api, ignore) == ('ROUND_TRIP_CONFIRMED' if fill else 'BUY_UNFILLED')
    assert not api.pending and api.qty == 0
    assert [tr for _,tr,_ in requests] == ['TTTC0012U','TTTC0013U'] + (
        ['TTTC0011U','TTTC0013U'] if fill else ['TTTC0013U'])
    for path, _, data in requests:
        assert data['EXCG_ID_DVSN_CD']=='NXT' and data['ORD_QTY']=='1' and data['ORD_DVSN']=='00'
        if path=='order-cash':
            assert data['PDNO']=='424870'
        else:
            assert path=='order-rvsecncl' and data['QTY_ALL_ORD_YN']=='Y'
    assert requests[1][2]['ORGN_ODNO']=='1' and requests[1][2]['RVSE_CNCL_DVSN_CD']=='01'
    final = requests[-1][2]
    assert final['ORGN_ODNO']==('3' if fill else '2')
    assert final['RVSE_CNCL_DVSN_CD']==('01' if fill else '02')
    assert final['ORD_UNPR']==('2805' if fill else '0')
    with pytest.raises(ValueError):
        p.order_fields('NXT',p.CODE,p.BUY,975)
