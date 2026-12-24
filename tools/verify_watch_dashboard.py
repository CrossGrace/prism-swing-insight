"""Offline browser contract for live registry changes. Never use operator DB paths."""
import hashlib
import json
import os
from pathlib import Path
import subprocess
import sys
import sqlite3
from datetime import date,timedelta
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright, expect


sys.path.insert(0,str(Path(__file__).resolve().parents[1]))
from tools.watch_paper import daily_replay


def verify_continuity(page,url,code,paper):
    """Synthetic projection only. Exercise long books, including older fills and a skipped plan."""
    snapshot=page.request.get(url+'api/gui/v1/snapshot?ticker='+code+'&view=paper-policy').json()
    row=next(x for x in snapshot['forward']['items'] if x['policy']=='r4')
    row.update(status='MARKED',noPlan=False)
    book=row['book']
    page.route('**/api/gui/v1/snapshot?*',lambda route:route.fulfill(json=snapshot))
    last=date(2026,12,22)
    dates=[str(d) for i in reversed(range(180)) if (d:=last-timedelta(days=i)).weekday()<5][-113:]
    history,gap,today=dates[-3:]
    buys=dates[-43:-2]
    fills=[dict(date=d,minute=600,qty=1,price=50000,side='buy') for d in buys]
    fills.append(dict(date=today,minute=610,qty=41,price=50800,side='sell'))
    days=[]
    for day in dates:
        count=sum(f['date']<=day for f in fills)
        held=count if day<today else 0
        close=50400 if day==gap else 50800
        cash=10000000-50000*held if day<today else 10032800
        equity=cash+held*close
        days.append(dict(date=day,status='MARKED',open=50000,high=51000,low=49200,close=close,lastMinute=919,
                         mark=close,cash=cash,equity=equity,shares=held,count=count,net=(equity-10000000)/100000,
                         modelLabel='Luna 6 · max' if day<=history else None if day==gap else 'Astra 6.3 · low'))
    book.update(days[-1],historyThrough=history,missingDecisions=[gap],missingBeforeStart=[],fills=fills[::-1])
    picker=paper.get_by_role('combobox',name='대표 모의 평가일')
    stats=paper.locator('.representative-stats')
    model=paper.locator('.representative-model')
    entries=paper.locator('.representative-fills')
    for width,size in ((390,113),(1440,68),(320,113)):
        page.set_viewport_size({'width':width,'height':900})
        book.update(start=dates[-size],days=days[-size:])
        page.clock.fast_forward(61000)
        expect(paper).to_contain_text(dates[-size]+' ~ '+today)
        expect(picker).to_have_value(today)
        expect(model).to_contain_text('Astra 6.3 LOW')
        expect(stats).to_contain_text('42건')
        expect(paper.locator(f'svg[data-bars="{size}"] [data-history-through="{history}"]')).to_have_count(2)
        expect(paper.locator('svg [data-side="buy"]')).to_have_count(41)
        expect(paper.locator('svg [data-side="sell"]')).to_have_count(1)
        expect(paper.get_by_text('12/22',exact=True)).to_have_count(2)
        if not entries.is_visible():
            paper.locator('summary').click()
        expect(entries.locator('div')).to_have_count(42)
        marker=paper.locator('svg[aria-label="대표 모의 누적 수익률"] circle')
        end=marker.get_attribute('cx')
        picker.select_option(history)
        assert float(marker.get_attribute('cx'))<float(end)
        expect(paper.locator(f'svg[data-bars="{size}"]')).to_have_count(2)
        expect(stats).to_contain_text('41건')
        expect(stats).to_contain_text('현금 7,950,000원')
        expect(model).to_contain_text('Luna 6 MAX')
        expect(entries.locator('div')).to_have_count(41)
        expect(entries).not_to_contain_text(today)
        paper.get_by_role('button',name='대표 모의 다음 거래일').click()
        expect(picker).to_have_value(gap)
        expect(model).to_contain_text('장전 판단 누락')
        expect(stats).to_contain_text('10,016,400원')
        expect(stats).to_contain_text('+0.16%')
        expect(stats).to_contain_text('보유 41주')
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth+1')
        paper.get_by_role('button',name='최신',exact=True).click()
        expect(picker).to_have_value(today)
        expect(stats).to_contain_text('보유 0주')
        expect(marker).to_have_attribute('cx',end)
        expect(entries).to_contain_text(today)
        assert page.evaluate('document.documentElement.scrollWidth<=innerWidth+1')


def seed(root,save,ticker):
    dates=[str(date(2025,1,1)+timedelta(days=i)) for i in range(40)]
    records={}
    (root/'market').mkdir()
    db=sqlite3.connect(root/'market/mi.sqlite3')
    try:
        db.executescript('''CREATE TABLE db1_config(calendar); CREATE TABLE db1_raw(id,seen);
            CREATE TABLE db1_bars(id,symbol,interval,origin,basis,start,end,available,written,confirmed,ohlcv);''')
        db.execute('INSERT INTO db1_config VALUES (?)',(json.dumps(dict(watch_prices=1,symbols=[ticker])),))
        for i,day in enumerate(dates):
            price={28:92,29:90,30:91,31:90}.get(i,100)
            record=dict(open=price,high=price+1,low=price-1,close=price,volume=100)
            if i==31:
                record.update(high=100,low=84)
            records[day]=record
            t=day+'T00:00:00.000000+00:00'
            db.execute('INSERT INTO db1_raw VALUES (?,?)',(i,t))
            db.execute('INSERT INTO db1_bars VALUES (?,?,?,?,?,?,?,?,?,?,?)',
                       (i,ticker,'1d','receipt','unadjusted',t,t,t,t,1,json.dumps(record)))
        db.commit()
    finally:
        db.close()
    at='2025-02-11T00:00:00.000000+00:00'
    save(ticker+'/prices.json',dict(symbol=ticker,decisionEligible=False,as_of=at,status='PARTIAL',
         daily={'regularClose':12345,'through':dates[-1]},minute={},patterns={}))
    save(ticker+'/daily-replay.json',dict(daily_replay(ticker,dates,records),as_of=at))


def verify(root):
    def save(file, value):
        (root/file).write_text(json.dumps(value), encoding='utf-8')

    registry={'010060':'OCI홀딩스', '123456':'첫 기업'}
    save('symbols.json',registry)
    script="""
        import {createLocalDashboardServer} from './server/local-dashboard.mjs';
        const server=createLocalDashboardServer();
        server.listen(0,'127.0.0.1',()=>console.log(server.address().port));
    """
    env=dict(PATH=os.environ['PATH'],HOME=str(root),PRISM_STORAGE_ROOT=str(root/'empty'),
             PRISM_WATCH_ROOT=str(root),PRISM_PAPER_PYTHON=sys.executable,PRISM_SWING_CONTROL=str(root/'control'),PRISM_DISABLE_SIGNAL_PUBLISH='1')
    with subprocess.Popen(['node','--input-type=module','-e',script],env=env,
                          stdout=subprocess.PIPE,text=True) as dashboard:
        try:
            url='http://127.0.0.1:'+str(int(dashboard.stdout.readline()))+'/'
            with sync_playwright() as engine:
                browser=engine.chromium.launch()
                page=browser.new_page(viewport={'width':320,'height':820})
                errors=[]
                page.on('pageerror',lambda err: errors.append(str(err)))
                writes=[]
                def check_request(r):
                    if r.method=='POST' and r.url==url+'api/gui/v1/decision-model':
                        writes.append(r.post_data_json)
                    elif r.method!='GET' or not r.url.startswith(url):
                        errors.append(r.method)
                page.on('request',check_request)
                for width in (1440,390,320):
                    page.set_viewport_size({'width':width,'height':820})
                    page.goto(url+'#/live-status')
                    expect(page.locator('#symbol-controls')).to_be_hidden()
                    expect(page.locator('.balance-total span')).to_have_text('당일 확정 운용금')
                    expect(page.locator('.balance-total b')).to_have_text('모름')
                    expect(page.locator('.plan-row').first).to_contain_text('오늘 운용 기록 미확인')
                    expect(page.locator('.plan-row').last).to_contain_text('모의투자만')
                    expect(page.locator('.plan-row')).to_have_count(2)
                    expect(page.locator('.plan-row span:first-child small')).to_have_text(['010060','005850'])
                    assert page.evaluate('document.documentElement.scrollWidth<=innerWidth+1')
                    page.get_by_role('button',name='종목별 현황').click()
                    expect(page.locator('.live-card')).to_have_count(1)
                    page.get_by_role('button',name='에스엘',exact=True).click()
                    expect(page.locator('.live-card')).to_have_attribute('data-symbol','005850')
                    page.reload()
                    expect(page.locator('.live-card')).to_have_attribute('data-symbol','005850')
                    page.get_by_role('button',name='종합 현황').click()
                    page.locator('.plan-row').last.click()
                    expect(page.locator('.live-card')).to_have_attribute('data-symbol','005850')
                    page.click('[data-tab-id="live-policy"]')
                    expect(page.locator('.live-card')).to_have_count(2)
                    expect(page.locator('.live-card[data-symbol="005930"]')).to_have_count(0)
                    expect(page.locator('.live-card option[value="s1"]')).to_have_count(0)
                    expect(page.locator('.live-card option[value="r3"], .live-card option[value="base"]')).to_have_count(0)
                    expect(page.locator('.live-card .trade-archive')).to_have_count(2)
                    expect(page.locator('#symbol-controls')).to_be_hidden()
                    expect(page.locator('.watch-summary,.hts,.balance-total')).to_have_count(0)
                    assert page.evaluate('document.documentElement.scrollWidth<=innerWidth+1')
                page.goto(url+'#/market-intelligence/123456')
                expect(page.locator('.research')).to_have_attribute('data-tab','macro')
                expect(page.locator('#ticker')).to_be_hidden()
                page.get_by_role('button',name='투자자 수급').click()
                expect(page.locator('#content')).to_contain_text('수급 저장소가 이 서버에 연결되지 않았습니다')
                page.get_by_role('button',name='종목별 자료').click()
                expect(page.locator('#content')).to_contain_text('첫 기업')
                ticker='654321'
                registry[ticker]='두번째 기업'
                (root/ticker).mkdir()
                seed(root,save,ticker)
                save(ticker+'/diagnostic.json',dict(ticker=ticker,mode='MINUTE_DIAGNOSTIC',
                     status='INSUFFICIENT',decisionEligible=False))
                save('symbols.json',registry)
                page.click('#refresh')
                page.select_option('#ticker',ticker)
                expect(page.locator('#content')).to_contain_text('두번째 기업')
                page.get_by_role('button',name='시세·패턴').click()
                expect(page.locator('#content')).to_contain_text('12,345원')
                page.get_by_role('button',name='종목별 자료').click()
                for tab,expected in [('market-intelligence','저장된 기업자료가 없습니다'),
                                     ('paper-policy','분봉 자료가 부족합니다'),
                                     ('agentic-decision','정기 모의 판단을 확인할 수 없습니다')]:
                    page.click('[data-tab-id="'+tab+'"]')
                    expect(page.locator('#content')).to_contain_text(expected)
                    if tab=='paper-policy':
                        expect(page.locator('.trade-menu button')).to_have_count(1)
                        page.locator('.watch-jumps button').nth(1).click()
                        expect(page.locator('svg[aria-label="일별 누적 수익률"]')).to_be_in_viewport()
                        expect(page.locator('svg[aria-label="일봉 가격과 매수·매도 체결가"]')).to_have_attribute('data-bars','10')
                        expect(page.locator('svg[aria-label="일별 누적 수익률"]')).to_have_attribute('data-bars','10')
                        expect(page.locator('button.journal-row')).to_have_count(2)
                        page.locator('button.journal-row').first.click()
                        expect(page.locator('.trade-focus')).to_contain_text('번째 체결')
                        expect(page.locator('.trade-intervals button')).to_have_count(2)
                    expect(page.locator('#ticker')).to_have_value(ticker)
                    assert page.evaluate('document.documentElement.scrollWidth<=innerWidth+1')
                page.click('[data-tab-id="live-status"]')
                expect(page.locator('.balance-total')).to_be_visible()
                expect(page.locator('.watch-summary,.hts,#content svg')).to_have_count(0)
                expect(page.locator('#ticker')).to_be_hidden()
                page.click('[data-tab-id="market-intelligence"]')
                page.reload()
                page.get_by_role('button',name='종목별 자료').click()
                expect(page.locator('#content')).to_contain_text('두번째 기업')
                del registry[ticker]
                save('symbols.json',registry)
                page.click('#refresh')
                expect(page.locator('#content')).to_contain_text('선택한 종목을 찾을 수 없습니다')
                # LS ELECTRIC is not listed unless it is enrolled.
                expect(page.locator('#ticker option')).to_have_count(2)
                registry['010120']='LS ELECTRIC'
                save('symbols.json',registry)
                page.goto(url+'#/market-intelligence/010120')
                page.reload()
                page.get_by_role('button',name='시세·패턴').click()
                expect(page.locator('#content .watch-summary')).to_contain_text('LS ELECTRIC')
                expect(page.locator('#ticker option[value="010120"]')).to_have_count(1)
                # A scheduled paper account remains visible without a live selection or brokerage.
                code='005850'
                registry[code]='에스엘'
                save('symbols.json',registry)
                day='2026-01-05'
                base=code+'/forward/'
                folder=base+'morning/'+day+'/'
                (root/folder).mkdir(parents=True)
                common=dict(mode='PAPER_ONLY',ticker=code,decisionEligible=False,policy='r4',
                            revision=1,updated=day+'T08:52:00+09:00')
                save(base+'selection.json',common)
                run=dict(common,date=day,automatic=True,status='PREOPEN')
                save(base+'scheduled.json',run)
                save(base+'r4-status.json',run)
                save(base+'r4.json',dict(run,startedOn=day,cash=800000,shares=4,mark=50000,
                    equity=1000000,gaps=0,missingHours=0,fills=[],net=0,asOf=day+'T07:35:00+09:00'))
                answer=dict(action='WAIT',risk='LOW',rationale='정기 판단 예시입니다.',
                            warning='모의 자료입니다.',links=[],evidence_ids=['PRICE'])
                save(folder+'answer.json',dict(answer=answer,web=False,web_searches=0,model='gpt-6-luna',effort='max',
                    start=day+'T08:00:00+09:00',end=day+'T08:03:00+09:00'))
                source=hashlib.sha256((root/folder/'answer.json').read_bytes()).hexdigest()
                save(folder+'plan.json',dict(common,date=day,source=source,ids=['PRICE'],priorClose=50000,
                    completed=day+'T08:03:01+09:00',answer=answer))
                for width in (320,390,1440):
                    page.set_viewport_size({'width':width,'height':820})
                    page.goto(url+'#/agentic-decision/'+code)
                    page.reload()
                    expect(page.locator('.forward-paper')).to_contain_text('주식 비중 20.00%')
                    expect(page.locator('#content')).to_contain_text('정기 판단 예시입니다.')
                    assert page.evaluate('document.documentElement.scrollWidth<=innerWidth+1')
                    expect(page.locator('.decision-model strong')).to_have_text('R4 | Astra 6.3 Low')
                    expect(page.locator('.oci-detail').first).to_contain_text('Luna 6 · max')
                assert not writes
                card=page.locator('.decision-model')
                card.get_by_role('combobox',name='모델',exact=True).select_option('gpt-6-luna')
                expect(card.get_by_role('combobox',name='추론 강도')).to_have_value('max')
                card.get_by_role('button',name='변경 저장').click()
                expect(card.get_by_role('status')).to_contain_text('저장했습니다')
                page.reload()
                expect(card.locator('strong')).to_have_text('R4 | Luna 6 Max')
                card.get_by_role('combobox',name='모델',exact=True).select_option('gpt-6.3-astra')
                expect(card.get_by_role('combobox',name='추론 강도')).to_have_value('low')
                card.get_by_role('combobox',name='추론 강도').select_option('medium')
                card.get_by_role('button',name='변경 저장').click()
                expect(card.locator('strong')).to_have_text('R4 | Astra 6.3 Medium')
                expect(page.locator('.oci-detail').first).to_contain_text('Luna 6 · max')
                page.goto(url+'#/paper-policy/'+code)
                expect(page.locator('.watch-summary')).to_be_visible()
                expect(page.locator('#content > .representative:first-child')).to_contain_text('R4 | Astra 6.3 MEDIUM')
                expect(page.locator('.representative')).to_contain_text('날짜별 시세와 평가 기록을 확인하지 못했습니다')
                expect(page.locator('.forward-paper, .forward-actions')).to_have_count(0)
                page.goto(url+'#/agentic-decision/'+code)
                page.get_by_text('모의 운용 관리',exact=True).click()
                expect(page.locator('.forward-actions select')).to_have_value('r4')
                expect(page.locator('.forward-actions option[value=r4]')).to_have_text('R4 | Astra 6.3 Medium')
                assert writes==[dict(ticker=code,model='gpt-6-luna',effort='max',revision=0),
                                dict(ticker=code,model='gpt-6.3-astra',effort='medium',revision=1)]
                # The visible paper tab polls the selected ledger, without rerunning a policy.
                page.clock.install()
                today='2026-12-22'
                mark=dict(date=today,status='MARKED',open=50000,high=51000,low=49200,close=50800,lastMinute=919,
                          net=0,equity=10000000,priorCompleteClose=50000,continuousLast=919,
                          decisionModel=dict(model='gpt-6-luna',effort='max',revision=1))
                current=dict(common,automatic=True,date=today,status='MARKED',updated=today+'T16:46:00+09:00')
                save(base+'r4-status.json',current)
                save(base+'r4.json',dict(current,startedOn=today,cash=10000000,shares=0,mark=50800,
                    equity=10000000,gaps=0,missingHours=0,fills=[],net=0,asOf=today+'T16:40:00+09:00',
                    lastMinute=919,days=[mark],sources=['fixture'],missingBeforeStart=['2026-12-21']))
                page.goto(url+'#/paper-policy/'+code)
                paper=page.locator('#content > .representative:first-child')
                for width in (390,1440):
                    page.set_viewport_size({'width':width,'height':900})
                    expect(paper).to_contain_text('Luna 6 MAX')
                    expect(paper).to_contain_text('Astra 6.3 MEDIUM')
                    expect(paper).to_contain_text('15:19')
                    expect(paper).to_contain_text('0건')
                    expect(paper).to_contain_text('50,800원')
                    expect(paper.locator('svg[aria-label="대표 모의 시세와 체결가"]')).to_have_attribute('data-bars','1')
                    # One valuation day has no line to draw: the notice replaces the lone dot.
                    expect(paper).to_contain_text('수익률 선은 두 번째 거래일부터 그립니다.')
                    expect(paper.locator('svg[aria-label="대표 모의 누적 수익률"]')).to_have_count(0)
                    assert page.evaluate('document.documentElement.scrollWidth<=innerWidth+1')
                save(base+'r4-status.json',dict(current,status='MISSING',reason='NO_PLAN'))
                page.clock.fast_forward(61000)
                expect(paper).to_contain_text('갱신 보류')
                expect(paper).to_contain_text('마지막 정상 원장')
                expect(paper).to_contain_text('50,800원')
                verify_continuity(page,url,code,paper)
                assert len(writes)==2
                assert not errors,errors
                browser.close()
        finally:
            dashboard.terminate()


if __name__=='__main__':
    with TemporaryDirectory() as directory:
        verify(Path(directory))
