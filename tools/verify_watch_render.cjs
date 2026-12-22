// Operator check. Restrict the browser to GET on the private dashboard origin.
const assert=require('node:assert/strict');
const {chromium}=require('playwright');

async function verify(ticker) {
  assert.match(ticker,/^[0-9]{6}$/);
  const origin='http://10.255.255.253:8283';
  const browser=await chromium.launch();
  try {
    const page=await browser.newPage({viewport:{width:390,height:844},serviceWorkers:'block'});
    page.setDefaultTimeout(5500);
    const errors=[];
    page.on('pageerror',()=>errors.push('SCRIPT'));
    await page.route('**/*',route=>{
      const req=route.request();
      if(req.method()==='GET' && new URL(req.url()).origin===origin) return route.continue();
      errors.push('REQUEST');
      return route.abort();
    });
    await page.goto(origin+'/#/paper-policy/'+ticker);
    await page.locator('.trade-board').waitFor();
    // The daily replay is a past record. That area is closed while a current policy has a result.
    const past=page.locator('.trade-archive:not([open]):has(button) > summary');
    if(await past.count()) await past.click();
    const daily=page.locator('.trade-menu button').filter({hasText:'일봉 빠른 모의'});
    await daily.click();
    assert.equal(await page.inputValue('#ticker'),ticker);
    const price=page.locator('svg[aria-label="일봉 가격과 매수·매도 체결가"]');
    const curve=page.locator('svg[aria-label="일별 누적 수익률"]');
    await price.waitFor();
    await curve.waitFor();
    assert.ok(Number(await price.getAttribute('data-bars'))>=2);
    assert.equal(await price.getAttribute('data-bars'),await curve.getAttribute('data-bars'));
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); }
}
verify(process.argv[2]).catch(()=>{ process.exitCode=1; });
