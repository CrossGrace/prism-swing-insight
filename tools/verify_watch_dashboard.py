"""Offline browser contract for live registry changes. Never use operator DB paths."""
import json
import os
from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

from playwright.sync_api import sync_playwright, expect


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
                save(ticker+'/prices.json',dict(symbol=ticker,decisionEligible=False,
                     daily={'regularClose':12345},minute={},patterns={}))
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
