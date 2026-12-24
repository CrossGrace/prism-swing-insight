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
    await page.goto(origin+'/#/symbol/'+ticker+'/paper');
    await page.locator('.sym[data-mode=paper] .sym-picker').first().waitFor();
    // The daily replay is a past record. That group is closed while a current policy has a result.
    const past=page.locator('details:not([open]) > summary').filter({hasText:'과거 재생'});
    if(await past.count()) await past.click();
    const runs=page.locator('select[aria-label="과거 재생 고르기"]');
    await runs.selectOption('daily');
    assert.match(await runs.locator('option:checked').textContent(),/일봉 빠른 모의/);
    assert.equal(await page.locator('.sym-tabs button[aria-pressed=true]').count(),1);
    assert.equal(new URL(page.url()).hash,'#/symbol/'+ticker+'/paper');
    const price=page.locator('.sym-chart svg[data-frame=day]');
    const curve=page.locator('svg[aria-label="일별 누적 수익률"]');
    await price.waitFor();
    await curve.waitFor();
    assert.ok(Number(await price.getAttribute('data-bars'))>=2);
    assert.equal(await price.getAttribute('data-bars'),await curve.getAttribute('data-bars'));
    // The whole price chart is on the first screen of a phone.
    assert.ok(await price.evaluate(el=>el.getBoundingClientRect().bottom+scrollY<=innerHeight));
    assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth+1));
    assert.deepEqual(errors,[]);
  } finally { await browser.close(); }
}
verify(process.argv[2]).catch(()=>{ process.exitCode=1; });
