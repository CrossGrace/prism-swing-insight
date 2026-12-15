import {createHash} from 'node:crypto';
import {marketTimeline, timestamp} from '../../dashboard/swing/policy-lab/runtime/v3-market.mjs';
import {naverIndexDaily} from '../normalize_swing_v3_indexes.mjs';
import {apiUsageFetch, apiUsageProviderTransport, isApiUsageRealProviderTransport} from '../../api-usage/recorder.mjs';

export const PROFILES = ['FAST', 'STANDARD', 'FINANCE', 'TIME_MACHINE'];
const ENDPOINT = 'https://api.perplexity.ai';
export const ARCHIVE_PROFILE = 'TIME_MACHINE';
const DAY = 86_400_000;
const EVENT_PATTERNS = [
  ['RATE', /금리|연준|fomc|rate (?:decision|cut|hike)/i],
  ['MACRO', /물가|고용|소비자물가|cpi|payroll|gdp|inflation/i],
  ['SECTOR', /반도체|태양광|폴리실리콘|전력기기|semiconductor|solar/i],
];
const TICKERS = {'010060': 'OCI홀딩스', '010120': 'LS ELECTRIC'};
const PROVENANCE = ['KIS', 'NAVER', 'PERPLEXITY', 'GEMINI', 'TIME_MACHINE'];
const sha = input => createHash('sha256').update(JSON.stringify(input)).digest('hex');
const dayLabel = value => typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value);
const finiteCost = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

function citeUrl(input) {
  try {
    const url = new URL(input);
    if (url.protocol !== 'https:' || url.username || url.password || url.href.length > 850) return null;
    url.hash = '';
    for (const key of [...url.searchParams.keys()]) {
      if (/^utm_|^(?:fbclid|gclid|ref)$/i.test(key)) url.searchParams.delete(key);
    }
    url.searchParams.sort();
    return url;
  } catch {
    return null;
  }
}

function publication(value, fallback, archived) {
  if (dayLabel(value)) {
    const date = Date.parse(value + 'T00:00:00Z');
    if (!Number.isFinite(date) || new Date(date).toISOString().slice(0, 10) !== value) return NaN;
    return archived ? date + DAY : date <= fallback ? Math.min(date + DAY, fallback) : NaN;
  }
  return value != null ? timestamp(value) : archived ? NaN : fallback;
}

function extractEvents(raw, {provider, availableAt, archived, ticker}) {
  const at = timestamp(availableAt);
  const seen = new Set();
  const events = [];
  for (const source of raw ?? []) {
    if (events.length >= 20) break;
    const url = citeUrl(source?.url);
    const title = typeof source?.title === 'string' ? source.title.trim().replace(/\s+/g, ' ').slice(0, 220) : '';
    const description = typeof source?.snippet === 'string' ? source.snippet.trim().replace(/\s+/g, ' ').slice(0, 240) : '';
    const observed = publication(source?.publishedAt ?? source?.date, at, archived);
    const indexed = source?.indexedAt === undefined ? at : timestamp(source.indexedAt);
    const signatures = url && [url.href, title.toLowerCase().replace(/[^\p{L}\p{N}]/gu, '')];
    if (!url || !title || !(observed <= at && indexed <= at) || signatures.some(key => seen.has(key))) continue;
    signatures.forEach(key => seen.add(key));
    const disclosure = ['dart.fss.or.kr', 'opendart.fss.or.kr', 'kind.krx.co.kr'].includes(url.hostname);
    const category = disclosure ? 'DISCLOSURE' : EVENT_PATTERNS.find(([, re]) => re.test(title))?.[0] ?? 'NEWS';
    events.push({id: sha([provider, ticker, url.href, observed, at]), ticker, series: disclosure ? 'DART' : 'NEWS',
      observedAt: new Date(observed).toISOString(), availableAt, source: provider + ' · ' + url.hostname,
      historicalOnly: archived, value: title + (description ? ' — ' + description : ''), url: url.href, category, provider});
  }
  return events;
}

function agentResults(body) {
  return (body.output ?? []).flatMap(item => {
    if (item.type === 'search_results') return (item.results ?? []).map(result => ({
      ...result, date: result.date ?? result.published_date,
    }));
    if (item.type === 'finance_results') return (item.results ?? []).flatMap(result =>
      (result.sources ?? []).map(url => ({url, title: 'Finance Search · ' + result.category})));
    if (item.type !== 'message') return [];
    return (item.content ?? []).flatMap(content => (content.annotations ?? [])
      .filter(row => row.type === 'url_citation').map(row => row.url_citation ?? row));
  });
}

async function jsonRequest(fetcher, url, options) {
  const response = await fetcher(url, {...options, signal: AbortSignal.timeout(12_000), redirect: 'error'});
  if (!response.ok) throw new Error('HTTP_' + response.status);
  return response.json();
}

export async function perplexity({profile, ticker, asOf}, {
  key, fetcher = apiUsageProviderTransport, clock = () => Date.now(),
} = {}) {
  if (!PROFILES.includes(profile) || !Object.hasOwn(TICKERS, ticker)) throw new Error('프로필 또는 종목이 올바르지 않습니다.');
  const started = clock();
  const archived = profile === ARCHIVE_PROFILE;
  const cutoff = timestamp(asOf);
  if (archived && !(started - 365 * DAY <= cutoff && cutoff < started)) throw new Error('Time Machine 검색은 직전 365일의 확정 시각이 필요합니다.');
  if (!archived && asOf !== undefined) throw new Error('현재 검색은 과거 시각으로 기록할 수 없습니다.');
  const provider = archived ? 'TIME_MACHINE' : 'PERPLEXITY';
  const id = sha([provider, profile, ticker, asOf, started]);
  if (!key) return {id, provider, profile, ticker, status: 'NOT_CONFIGURED', latencyMs: null,
    costUsd: null, events: [], receivedAt: new Date(started).toISOString(), cutoff: asOf ?? null};
  const query = '코스피 코스닥 ' + TICKERS[ticker] + ' 관련 금리 정책 업종 수급 뉴스 공식 발표';
  const request = archived ? {query, snapshot_as_of: new Date(cutoff).toISOString(), max_results: 10}
    : {input: query + '. 기사 및 공식 발표의 출처를 검색하세요. 매매 권고는 생략합니다.',
      effort: profile === 'FAST' ? 'fast' : 'low', max_output_tokens: profile === 'FAST' ? 400 : 900,
      tools: [{type: 'web_search'}, ...(profile === 'FINANCE' ? [{type: 'finance_search'}] : [])], store: false};
  try {
    const providerFetch = apiUsageFetch(fetcher, 'perplexity', 'swing_v3_market_providers', {
      providerDispatch: isApiUsageRealProviderTransport(fetcher),
    });
    const data = await jsonRequest(providerFetch, ENDPOINT + (archived ? '/search' : '/v1/agent'), {
      method: 'POST', headers: {'Content-Type': 'application/json', Authorization: 'Bearer ' + key},
      body: JSON.stringify(request),
    });
    const received = clock();
    const receivedAt = new Date(received).toISOString();
    const availableAt = archived ? new Date(cutoff).toISOString() : receivedAt;
    const events = extractEvents(archived ? data.results : agentResults(data), {provider, availableAt, archived, ticker});
    const costUsd = finiteCost(data.usage?.cost?.total_cost ?? data.usage?.total_cost);
    return {id, provider, profile, ticker, status: events.length ? 'OK' : 'NO_EVIDENCE', events,
      latencyMs: received - started, costUsd, receivedAt, cutoff: archived ? availableAt : null};
  } catch (error) {
    const received = clock();
    return {id, provider, profile, ticker, status: 'FAILED', events: [], latencyMs: received - started,
      costUsd: null, receivedAt: new Date(received).toISOString(), cutoff: asOf ?? null,
      error: /^HTTP_\d{3}$/.test(error.message) ? error.message : 'PROVIDER_UNAVAILABLE'};
  }
}

export async function naverDaily({fetcher = fetch, clock = () => Date.now()} = {}) {
  const started = clock();
  const indices = ['KOSPI', 'KOSDAQ'];
  const payloads = await Promise.all(indices.map(symbol => jsonRequest(fetcher,
    'https://api.stock.naver.com/chart/domestic/index/' + symbol + '?periodType=dayCandle', {})));
  const receivedAt = new Date(clock()).toISOString();
  const rows = indices.flatMap((symbol, index) => naverIndexDaily(payloads[index], symbol))
    .filter(row => timestamp(row.availableAt) <= timestamp(receivedAt))
    .map(row => ({...row, provider: 'NAVER'}));
  return {rows, receipt: {id: sha(['NAVER', receivedAt]), provider: 'NAVER', profile: 'DAILY',
    status: rows.length ? 'OK' : 'NO_EVIDENCE', receivedAt, cutoff: null, latencyMs: clock() - started, costUsd: 0}};
}

export function providerCapture(provider, payload) {
  if (!['KIS', 'NAVER', 'GEMINI'].includes(provider)) throw new Error('지원하지 않는 수집원입니다.');
  const receivedAt = payload?.receivedAt;
  const at = timestamp(receivedAt);
  if (!Number.isFinite(at)) throw new Error('수집 완료 시각이 필요합니다.');
  const rows = provider === 'GEMINI'
    ? extractEvents(payload.sources, {provider, availableAt: receivedAt, archived: false, ticker: payload.ticker})
    : payload.rows.map(row => ({...row, provider}));
  if (rows.some(row => timestamp(row.availableAt) > at)) throw new Error('수집 이후 이용 가능 시각이 있는 행을 제외하세요.');
  marketTimeline(rows);
  return {rows, receipt: {id: sha([provider, receivedAt, rows.map(row => row.id)]), provider, profile: 'IMPORT',
    receivedAt, cutoff: null, status: rows.length ? 'OK' : 'NO_EVIDENCE',
    latencyMs: finiteCost(payload.latencyMs), costUsd: finiteCost(payload.costUsd)}};
}

export function evidenceBundle(base = {}, captures = []) {
  const market = new Map((base.market ?? []).map(row => [row.id, row]));
  const receipts = new Map((base.marketProviderReceipts ?? []).map(row => [row.id, row]));
  for (const {rows, receipt} of captures) {
    if (!PROVENANCE.includes(receipt?.provider) || !receipt.id) throw new Error('잘못된 공급자 수집 기록입니다.');
    for (const row of rows) {
      const prior = market.get(row.id);
      if (prior && !['id', 'series', 'ticker', 'observedAt', 'availableAt', 'value', 'source']
        .every(key => prior[key] === row[key])) throw new Error('시장 데이터 식별자 충돌');
      market.set(row.id, {...prior, ...row});
    }
    const {events, ...metric} = receipt;
    receipts.set(receipt.id, metric);
  }
  const result = {...base, market: [...market.values()], marketProviderReceipts: [...receipts.values()]};
  marketTimeline(result.market);
  return result;
}
