"""Offline browser contract for live registry changes. Never use operator DB paths."""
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
             PRISM_WATCH_ROOT=str(root),PRISM_DISABLE_SIGNAL_PUBLISH='1')
    with subprocess.Popen(['node','--input-type=module','-e',script],env=env,
                          stdout=subprocess.PIPE,text=True) as dashboard:
        try:
            url='http://127.0.0.1:'+str(int(dashboard.stdout.readline()))+'/'
            with sync_playwright() as engine:
                browser=engine.chromium.launch()
                page=browser.new_page(viewport={'width':320,'height':820})
                errors=[]
                page.on('pageerror',lambda err: errors.append(str(err)))
                page.on('request',lambda r: errors.append(r.method) if r.method!='GET' or not r.url.startswith(url) else None)
                page.goto(url+'#/live-status/123456')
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
                expect(page.locator('#content')).to_contain_text('12,345원')
                for tab,expected in [('market-intelligence','확인된 기업자료가 없습니다'),
                                     ('paper-policy','분봉 자료가 부족합니다'),
                                     ('agentic-decision','당일 자동 판단 자료는 없습니다'),
                                     ('live-policy','등록된 실전투자 정책이 없습니다')]:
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
                page.reload()
                expect(page.locator('#content')).to_contain_text('두번째 기업')
                del registry[ticker]
                save('symbols.json',registry)
                page.click('#refresh')
                expect(page.locator('#content')).to_contain_text('선택한 종목을 찾을 수 없습니다')
                expect(page.locator('#ticker option')).to_have_count(3)
                registry['010120']='LS ELECTRIC'
                save('symbols.json',registry)
                page.goto(url+'#/live-status/010120')
                page.reload()
                expect(page.locator('#content .watch-summary')).to_contain_text('LS ELECTRIC')
                expect(page.locator('#ticker option[value="010120"]')).to_have_count(1)
                assert not errors,errors
                browser.close()
        finally:
            dashboard.terminate()


if __name__=='__main__':
    with TemporaryDirectory() as directory:
        verify(Path(directory))
