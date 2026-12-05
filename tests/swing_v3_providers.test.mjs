import test from 'node:test';
import assert from 'node:assert/strict';
import {perplexity, evidenceBundle, providerCapture} from '../tools/swing-v3-market/providers.mjs';
import {providerMetrics, providerStudy} from '../dashboard/swing/policy-lab/v3-provider-study.mjs';
import {promotionReview} from '../tools/review_swing_v3_promotion.mjs';

const clock = () => Date.parse('2026-12-05T12:00:00Z');
const source = {ticker: '010060'};
const archive = '2026-11-18T00:00:00Z';
const response = (json, status = 200) => new Response(JSON.stringify(json), {status});
const news = {url: 'https://example.org/story?utm_source=tracking', date: '2026-11-17', title: '연준 금리 변경', snippet: '공식 발표 확인'};

test('Time Machine uses frozen search and excludes post-cutoff, undated and duplicate results', async () => {
  const calls = [];
  const fetcher = async (url, options) => {
    calls.push([url, JSON.parse(options.body)]);
    return response({results: [news, {...news, url: 'https://example.org/story'},
      {...news, title: '늦은 기사', date: '2026-11-18', url: 'https://example.org/late'},
      {...news, title: '날짜 불명', date: undefined, url: 'https://example.org/unknown'},
      {...news, title: '늦게 수집', indexedAt: '2026-11-19T00:00:00Z', url: 'https://example.org/revised'},
    ]});
  };
  const actual = await perplexity({profile: 'TIME_MACHINE', ticker: source.ticker, asOf: archive},
    {key: 'fixture', fetcher, clock});
  assert.equal(calls[0][0], 'https://api.perplexity.ai/search');
  assert.equal(calls[0][1].snapshot_as_of, '2026-11-18T00:00:00.000Z');
  assert.equal(actual.events.length, 1);
  assert.equal(actual.events[0].category, 'RATE');
  assert.equal(actual.events[0].url, 'https://example.org/story');
  assert.equal(actual.events[0].availableAt, '2026-11-18T00:00:00.000Z');
  assert.equal(actual.receivedAt, '2026-12-05T12:00:00.000Z');
  assert.equal(actual.costUsd, null);
});

test('live finance uses cited sources without converting provider estimates to executable prices', async () => {
  const actual = await perplexity({profile: 'FINANCE', ticker: source.ticker}, {key: 'fixture', clock,
    fetcher: async (url, {body}) => {
      const request = JSON.parse(body);
      assert.ok(url.endsWith('/v1/agent'));
      assert.ok(request.tools.some(tool => tool.type === 'finance_search'));
      assert.equal(request.snapshot_as_of, undefined);
      return response({output: [{type: 'search_results', results: [news]}, {type: 'finance_results',
        results: [{category: 'quote', content: 'Not a market observation', sources: ['https://example.org/quote']}]}],
      usage: {cost: {total_cost: 0.005}}});
    }});
  assert.deepEqual(actual.events.map(row => row.series), ['NEWS', 'NEWS']);
  assert.equal(actual.costUsd, 0.005);
  assert.equal(actual.events[0].availableAt, actual.receivedAt);
  const failure = await perplexity({profile: 'FAST', ticker: source.ticker},
    {key: 'fixture', clock, fetcher: async () => response({}, 429)});
  assert.equal(failure.error, 'HTTP_429');
  const missing = await perplexity({profile: 'FAST', ticker: source.ticker}, {clock});
  assert.equal(missing.status, 'NOT_CONFIGURED');
  const metrics = providerMetrics([actual, actual, failure, {...missing, id: 'distinct'}]);
  assert.equal(metrics[0].costUsd, 0.005);
  assert.equal(metrics[0].calls, 1);
  assert.equal(metrics[1].calls, 1);
  assert.equal(metrics[1].missing, 1);
  assert.equal(metrics[1].costUsd, null);
});

test('provider comparison does not score missing evidence or assign late archive results to a real Luna arm', () => {
  const baseReport = {windows: {validation: {period: ['2026-11-17', '2026-11-18'],
    rows: [{id: 'M11', scenarios: [{liquidatedNet: 1.25}]}]}}};
  const collected = providerCapture('GEMINI', {ticker: source.ticker, receivedAt: archive, sources: [news]});
  const pack = evidenceBundle({}, [collected, collected]);
  assert.equal(pack.market.length, 1);
  assert.equal(pack.marketProviderReceipts.length, 1);
  const report = providerStudy(source, {...pack, providerDecisions: [{sourceArm: 'S05',
    archiveReplay: true, completedAt: archive}]}, baseReport);
  assert.equal(report.rows.length, 7);
  assert.equal(report.rows[0].net, 1.25);
  assert.equal(report.rows[5].status, 'INSUFFICIENT_INPUT');
  assert.equal(report.rows[5].net, null);
  assert.throws(() => providerCapture('KIS', {receivedAt: archive, rows: [{availableAt: '2026-12-01T00:00:00Z'}]}),
    /수집 이후/);
});

test('promotion requires complete passing initial and separate extended evidence', () => {
  const first = {version: 1, schema: 'prism-swing-v3-forward', ticker: source.ticker, planId: 'initial',
    range: ['2026-12-07', '2027-01-06'], verdict: 'OPERATOR_REVIEW', captured: 20, covered: 20,
    gates: {result: true, completeFrozenCalendar: true}};
  const second = {...first, planId: 'extension', range: ['2027-01-07', '2027-04-10'], captured: 60, covered: 60};
  assert.equal(promotionReview(first).verdict, 'HOLD');
  assert.equal(promotionReview(first, {...second, range: first.range}).verdict, 'HOLD');
  assert.equal(promotionReview(first, second).verdict, 'OPERATOR_REVIEW');
});

test('historical publication cuts off future data and duplicate archive receipts', async () => {
  const {dedupeArchivedNews, historicalSeries} = await import('../tools/swing-v3-market/history.mjs');
  const valid = {series: 'RATE_DECISION', value: 25, source: 'Publication fixture',
    observedAt: '2026-10-06T09:00:00Z', releasedAt: '2026-10-06T09:01:00Z'};
  assert.equal(historicalSeries([valid])[0].availableAt, valid.releasedAt);
  assert.throws(() => historicalSeries([{...valid, releasedAt: '2026-10-06T08:59:00Z'}]), /release timestamp/);
  const article = {series: 'NEWS', url: 'https://example.com/news', provider: 'TIME_MACHINE', value: 'Test',
    ticker: '010060', availableAt: valid.releasedAt};
  const duplicate = {...article, availableAt: '2026-10-06T10:03:00Z'};
  assert.deepEqual(dedupeArchivedNews([duplicate, article]), [article]);
});
