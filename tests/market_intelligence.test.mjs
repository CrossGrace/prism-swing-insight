import assert from 'node:assert/strict';
import {test} from 'node:test';
import handler from '../netlify/functions/market-intelligence.mjs';
import {dashboardSigningKey} from '../netlify/shared/dashboard-session.mjs';
import {collectMarketIntelligence, reportSections} from '../tools/collect_market_intelligence.mjs';
import {closeObservations, nasdaqCloses, solarCloses} from '../tools/collect_market_intelligence_closes.mjs';
import {marketTimeline} from '../dashboard/swing/policy-lab/runtime/v3-market.mjs';
import {REPORTS, WATCHLIST} from '../tools/market_intelligence_store.mjs';

const section = {summary: '확인된 사항입니다.', source_ids: [1, 2, 3, 4]};
const providerResponse = {
  status: 'completed',
  output: [{
    type: 'search_results',
    results: [
      {id: 1, url: 'https://www.example.com/news', title: 'Release', date: '2026-12-07'},
      {id: 2, url: 'https://www.example.com/news#duplicate', title: 'Duplicate'},
      {id: 3, url: 'https://www.example.com/future', title: 'Future', date: '2026-12-09'},
      {id: 4, url: 'javascript:alert(1)', title: 'Invalid URL'},
    ],
  }, {type: 'message', content: [{type: 'output_text', text: JSON.stringify({
    company: section, markets: section, sector: section, policy: {summary: '확인되지 않음', source_ids: []},
  })}]}],
  usage: {cost: {total_cost: 0.02}},
};

test('reports preserve verified source links and leave unsupported sections empty', () => {
  const result = reportSections(providerResponse, '2026-12-08');
  assert.deepEqual(result.map(({id, sources}) => [id, sources.length]), [
    ['company', 1], ['markets', 1], ['sector', 1], ['policy', 0],
  ]);
  assert.equal(result[3].summary, null);
  assert.throws(() => reportSections({...providerResponse, status: 'incomplete'}, '2026-12-08'));
});

test('daily collection respects enabled companies, KST boundaries and duplicate protection', async () => {
  let report;
  let searches = 0;
  const store = async (table, query, options) => {
    if (table === WATCHLIST) {
      assert.equal(query.enabled, 'eq.true');
      return [{ticker: '010060'}];
    }
    assert.equal(table, REPORTS);
    if (!options) return report ? [{ticker: report.ticker}] : [];
    assert.equal(query.on_conflict, 'ticker,report_date');
    report = JSON.parse(options.body);
    return [{ticker: report.ticker}];
  };
  const args = {store, key: 'test-key', log: () => {}, fetcher: async (url, options) => {
    searches++;
    assert.equal(url, 'https://api.perplexity.ai/v1/agent');
    assert.match(JSON.parse(options.body).input, /OCI홀딩스.*Section 232/s);
    return Response.json(providerResponse);
  }};
  const preopen = () => new Date('2026-12-07T22:35:00Z');
  await collectMarketIntelligence({...args, clock: preopen});
  assert.equal(report.report_date, '2026-12-08');
  assert.equal(report.phase, 'preopen');
  assert.equal(report.cost_usd, 0.02);
  await collectMarketIntelligence({...args, clock: preopen});
  assert.equal(searches, 1);

  report = undefined;
  const late = () => new Date('2026-12-08T00:15:00Z');
  await assert.rejects(collectMarketIntelligence({...args, clock: late}), /after 09:00/);
  let tick = 0;
  await assert.rejects(collectMarketIntelligence({...args, clock: () => ++tick < 3 ? preopen() : late()}), /010060/);
  assert.equal(report, undefined);
  await collectMarketIntelligence({...args, clock: late, allowLate: true});
  assert.equal(report.phase, 'late');
});

test('dashboard API requires its signed session and checks watchlist write origin', async t => {
  const settings = {sessionKey: 'test-session-key'};
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url.hostname, 'db.example.test');
    assert.equal(options.headers.apikey, 'sb_secret_test');
    if (options.method === 'PATCH') {
      assert.deepEqual(JSON.parse(options.body), {enabled: false});
      return Response.json([{enabled: false}]);
    }
    const date = url.searchParams.get('report_date');
    if (url.pathname.endsWith('watchlist')) return Response.json([{enabled: true}]);
    if (url.pathname.endsWith('archive')) return Response.json(!date || date === 'eq.2026-09-11'
      ? [{report_date: '2026-09-11', observations: []}] : []);
    if (url.pathname.endsWith('reports')) return Response.json(!date ? [{report_date: '2026-12-07', sections: []}] : []);
    assert.fail('Unexpected table ' + url.pathname);
  });
  globalThis.Netlify = {env: new Map([
    ['PRISM_DASHBOARD_ACCESS', JSON.stringify(settings)],
    ['SUPABASE_URL', 'https://db.example.test'],
    ['SUPABASE_SECRET_KEY', 'sb_secret_test'],
  ])};
  t.after(() => delete globalThis.Netlify);
  const endpoint = 'https://dashboard.example.test/.netlify/functions/market-intelligence?ticker=010060';
  assert.equal((await handler(new Request(endpoint))).status, 401);
  const expiry = Math.floor(Date.now() / 1000) + 3600;
  const signature = await crypto.subtle.sign('HMAC', await dashboardSigningKey(settings.sessionKey),
    new TextEncoder().encode('session:' + expiry));
  const headers = {cookie: '__Host-prism-session=' + expiry + '.' + Buffer.from(signature).toString('base64')};
  const response = await handler(new Request(endpoint, {headers}));
  assert.deepEqual(await response.json(), {report: {report_date: '2026-12-07', sections: []},
    archive: null, enabled: true, recentDates: ['2026-12-07', '2026-09-11']});
  const archived = await handler(new Request(endpoint + '&date=2026-09-11', {headers}));
  assert.deepEqual(await archived.json(), {report: null, enabled: true,
    archive: {report_date: '2026-09-11', observations: []}, recentDates: ['2026-12-07', '2026-09-11']});
  assert.equal((await handler(new Request(endpoint + '&date=2026-02-30', {headers}))).status, 400);
  const patch = {method: 'PATCH', body: '{"enabled":false}'};
  headers['content-type'] = 'application/json';
  assert.equal((await handler(new Request(endpoint, {...patch, headers}))).status, 403);
  const saved = await handler(new Request(endpoint, {...patch,
    headers: {...headers, origin: new URL(endpoint).origin}}));
  assert.deepEqual(await saved.json(), {enabled: false});
});


test('US closes keep their session dates and never backdate a live receipt', () => {
  const fred = 'observation_date,NASDAQCOM\n2026-09-09,100\n2026-09-10,103\n2026-09-11,.';
  const tan = '{t:"2026-09-10",o:40,h:42,l:39,c:42,v:500,a:42,ch:5},'
    + '{a:40,c:40,h:41,l:39,o:40,t:"2026-09-09",v:500,ch:.01}';
  const [nasdaq] = closeObservations('NASDAQ', nasdaqCloses(fred), null, '2026-09-10');
  const [solar] = closeObservations('SOLAR_DAILY', solarCloses(tan), '2026-09-10T23:05:00.000Z', '2026-09-10');
  assert.equal(nasdaq.marketDate, '2026-09-10');
  assert.equal(nasdaq.availableAt, '2026-09-10T22:30:00Z');
  assert.equal(nasdaq.availabilityBasis, 'estimated_public_close');
  assert.equal(solar.availableAt, '2026-09-10T23:05:00.000Z');
  assert.equal(solar.historicalOnly, false);
  assert.equal(closeObservations('SOLAR_DAILY', solarCloses(tan), '2026-09-10T20:59:00Z', '2026-09-10').length, 0);
  const timeline = marketTimeline([nasdaq, solar]);
  assert.equal(timeline(Date.parse('2026-09-10T23:00:00Z'), '010060').evidence.SOLAR_DAILY, undefined);
  assert.equal(timeline(Date.parse('2026-09-11T00:00:00Z'), '010060').evidence.SOLAR_DAILY.id, solar.id);
  assert.equal(timeline(Date.parse('2026-09-11T00:00:00Z'), '010120').evidence.SOLAR_DAILY, undefined);
});
