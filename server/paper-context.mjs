// Unsealed paper research only. No model, store, provider or execution capability.
import {priorIndicators} from './paper-indicators.mjs';
import {archivePort} from './handlers/mi-reader.mjs';
import {archiveOnly} from '../dashboard/swing/gui/mi-options.mjs';
import {isAgentDay} from '../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {kstDate} from '../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {bounds, calendarVersion, sessions} from '../tools/krx_sessions_2026.mjs';
import {digest} from '../tools/local_market_intelligence_verification.mjs';
import {check, PaperError, readArchive, utc, validateMetadata} from './paper-intelligence.mjs';

const hash = x => typeof x === 'string' && /^[a-f0-9]{64}$/.test(x);
const token = x => typeof x === 'string' && /^[\w.:-]{1,96}$/.test(x);
const text = x => typeof x === 'string' && x.trim() && x.length <= 2000 &&
  !/bearer\s|(?:secret|token|password|api[_-]?key|authorization)\s*[:=]|https?:\/\//i.test(x);

function inspect(obj, at, depth = 0) {
  check(depth < 16);
  if (!obj || typeof obj !== 'object') return;
  check(obj.decisionEligible !== false && obj.pit !== true && !obj.stale && !obj.failed && !obj.missing
    && !['stale','failed','error','missing'].includes(String(obj.status).trim().toLowerCase()));
  if (obj.windowStart != null) check(utc(obj.windowStart) <= utc(obj.windowEnd));
  for (const [key,value] of Object.entries(obj)) {
    const name = key.toLowerCase().replaceAll('_','');
    if (value != null && /^(?:windowstart|windowend|windowstartat|windowendat|startat|endat|announcedat|asof|timestamp|receivedat|cutoffat|receiptat|observationat|observationtime|observedthrough|periodend|windowto|barend)$/.test(name))
      check(utc(value) <= at, 'MI_FUTURE');
    inspect(value,at,depth+1);
  }
}

function metadata(r, asOf) {
  check(hash(r.id) && token(r.vintage) && isAgentDay(r.day) && ['complete','partial'].includes(r.quality)
    && ['observed','late','reconstructed'].includes(r.origin) && r.payload && !Array.isArray(r.payload)
    && typeof r.payload === 'object' && r.decisionEligible !== false && r.pit !== true);
  const captured = utc(r.captured), available = utc(r.available), inserted = utc(r.inserted);
  check(captured <= available && captured <= inserted && kstDate(Date.parse(available)) >= r.day && available <= asOf
    && inserted <= asOf && (r.receiptAt === undefined || utc(r.receiptAt) <= asOf), 'MI_FUTURE');
  return {id:r.id, entity:r.entity, day:r.day, source:r.source, vintage:r.vintage, origin:r.origin,
    quality:r.quality, captured, available, inserted, ageMs:Date.parse(asOf)-Date.parse(captured)};
}

// Keep an intact citation group or omit the entire fact. Never strip a future source
// and keep the assertion that depended on it.
function fact(item, kind, row) {
  check(item && typeof item === 'object');
  inspect(item,row.available);
  validateMetadata(item, row.available, row.day);
  if (kind === 'market' && row.source === 'DAILY') {
    check(token(item.id) && item.source === 'FRED' && isAgentDay(item.observationDate)
      && item.observationDate <= row.day && Number.isFinite(item.value));
    return {id:item.id, source:item.source, observationDate:item.observationDate, value:item.value};
  }
  if (row.source === 'dart') {
    check(typeof item.id === 'string' && /^\d{8,20}$/.test(item.id) && text(item.title));
    return {filing:item.id, title:item.title};
  }
  const summary = row.source === 'perplexity' ? item.title :
    row.entity === 'GLOBAL' ? item.text : item.summary;
  const links = row.source === 'perplexity' ? [item] : item.sources;
  check(text(summary) && Array.isArray(links) && links.length && links.length <= 12);
  const sources = links.map(link => {
    check(typeof link?.url === 'string' && URL.canParse(link.url));
    const url = new URL(link.url);
    check(url.protocol === 'https:' && !url.username && !url.password && !url.search && !url.hash);
    return {host:url.hostname, publishedAt:link.publishedAt ?? null, reference:digest(url.href)};
  });
  return {section:token(item.id) ? item.id : null, summary, sources};
}

function report(r, asOf) {
  const row = metadata(r, asOf);
  const {kind, payload:p} = r;
  check(r.slot === 'daily');
  const {sections, content, indicators, results, filings, ...fields} = p;
  if (kind === 'summary' && r.entity === 'GLOBAL') {
    const {items:ignored, ...header} = content ?? {};
    inspect(header,row.available);
    validateMetadata(header,row.available,row.day);
  }
  inspect(fields,row.available);
  validateMetadata(fields,row.available,row.day);
  let items;
  if (r.source === 'DAILY') {
    check(hash(r.vintage) && ['late','preopen','reconstructed'].includes(p.phase) && r.origin !== 'observed');
    items = kind === 'summary' ? (r.entity === 'GLOBAL' ? content?.items : content)
      : kind === 'market' ? indicators : sections;
  } else if (r.source === 'dart' && kind === 'stock') items = filings;
  else if (r.source === 'perplexity' && kind !== 'summary') items = results;
  check(Array.isArray(items) && items.length <= 100);
  const facts = [];
  let rejected = 'MI_NO_USABLE_FACT';
  for (const item of items) {
    try { facts.push(fact(item, kind, row)); }
    catch (e) {
      if (!(e instanceof PaperError)) throw e;
      if (e.message === 'MI_FUTURE') rejected = e.message;
    }
  }
  check(facts.length,rejected);
  check(p.provider == null || token(p.provider));
  const quality = facts.length === items.length && facts.length <= 12 ? row.quality : 'partial';
  return {...row, kind, quality, phase:r.source === 'DAILY' ? p.phase : null, provider:p.provider ?? null,
    facts:facts.slice(0,12), factsHash:digest(facts)};
}

function candle(r, asOf) {
  const row = metadata(r, asOf), p = r.payload;
  inspect(p,row.available);
  validateMetadata(p,row.available,row.day);
  const basis = r.entity.startsWith('INDEX.') ? 'index_reported' : 'unadjusted';
  check(r.source === 'ohlcv' && r.slot === '1d' && r.quality === 'complete'
    && p.provider === 'KIS' && p.price_basis === basis && (!p.daily_finality || p.daily_finality.status === 'final'));
  const closeAt = Date.parse(r.day+'T00:00:00+09:00') + bounds(r.day).close * 60000;
  check(Date.parse(row.captured) >= closeAt, 'MI_FUTURE');
  if (p.session?.exchange_session_close_at) {
    const end = utc(p.session.exchange_session_close_at);
    check(Date.parse(end) === closeAt && end <= row.captured, 'MI_FUTURE');
  }
  const {open,high,low,close,volume} = p;
  check([open,high,low,close].every(Number.isFinite) && low > 0 && low <= Math.min(open,close)
    && high >= Math.max(open,close) && (volume === null || (Number.isFinite(volume) && volume >= 0)));
  return {...row, kind:'candle', provider:'KIS', basis, facts:[{open,high,low,close,volume}]};
}

// Derive only from the exact, contiguous, closed KRX sessions included in this request.
// /indicators v1 does not expose each underlying insertion time.
function averages(bars, days) {
  const points = [];
  for (const period of [5,20]) {
    const used = bars.slice(-period);
    if (used.length !== period || used.some((b,i) => b.day !== days.at(i-period) || b.origin !== used[0].origin)) continue;
    const latest = used.at(-1);
    const inputs = used.map(b => b.id);
    const latestTime = field => used.map(b => b[field]).sort().at(-1);
    const captured = latestTime('captured');
    const value = used.reduce((sum,b) => sum+b.facts[0].close,0)/period;
    if (Number.isFinite(value)) points.push({entity:latest.entity, day:latest.day, basis:latest.basis,
      source:'sma-v1', id:digest(['sma-v1',inputs]), kind:'indicator', origin:'derived',
      captured, available:latestTime('available'), inserted:latestTime('inserted'),
      ageMs:latest.ageMs + Date.parse(latest.captured)-Date.parse(captured), facts:[{period,value,inputs}]});
  }
  return points;
}

export async function cumulativeContext({env=process.env, get, maxAgeMs, sector, summaryLimit=60}, {ticker,date,asOf}) {
  check(sessions.includes(date) && kstDate(Date.parse(utc(asOf))) === date && asOf === utc(asOf), 'MI_ASOF');
  check([60,100].includes(summaryLimit), 'MI_CONFIG');
  const port = archivePort(env), stock = 'KR.'+ticker;
  check(port && (sector === undefined || (token(sector) && sector.startsWith('SECTOR.'))), 'MI_CONFIG');
  const days = sessions.filter(day => day < date).slice(-20);
  const previous = days.at(-1), from = days[0] ?? date;
  const indicators = {}, evidence = [], gaps = {}, ids = new Set(), future = new Set();
  const gap = (key,reason) => { gaps[key] ??= reason; };
  async function read(key, route, params) {
    let view;
    try { view = await readArchive(port, route, {...params, asOf, limit:route === 'today' ? String(summaryLimit) : route === 'indicators' ? '1' : '60'}, get); }
    catch (err) {
      if (!['MI_HTTP','MI_TRANSPORT','MI_UNAVAILABLE','MI_TOO_LARGE'].includes(err.message)) throw err;
      gap(key,err.message);
      return null;
    }
    check(view?.api === 1 && view.schema === 1, 'MI_VERSION');
    check(archiveOnly(view), 'MI_FIXTURE');
    check(view.decisionEligible === undefined && view.evidence !== 'retrospective_only', 'MI_UNSEALED');
    check(view.date === date && utc(view.asOf) === asOf && (!view.entity || view.entity === params.entity), 'MI_ASOF');
    return view;
  }
  function add(row) {
    check(!ids.has(row.id), 'MI_AMBIGUOUS');
    ids.add(row.id);
    evidence.push(row);
  }
  function include(r, dimension, convert) {
    try {
      const row = convert(r,asOf);
      add(row);
      return row;
    } catch (e) {
      if (!(e instanceof PaperError) || e.message === 'MI_AMBIGUOUS') throw e;
      if (e.message === 'MI_FUTURE') future.add(dimension);
      else gap(dimension,e.message);
    }
  }
  const today = await read('reports','today',{entity:stock});
  if (today) {
    check(Array.isArray(today.current) && Array.isArray(today.previous) && Array.isArray(today.issues));
    check(today.current.length <= 100 && today.previous.length <= summaryLimit && today.issues.length <= 30);
    if (today.currentNext !== null || today.previousNext !== null || today.issuesNext !== null) gap('reports','MI_TRUNCATED');
    for (const issue of today.issues) {
      check(issue?.day === date && hash(issue.job) && utc(issue.at) <= asOf, 'MI_RECEIPT');
      if (issue.status !== 'not_due') gap('collection','INCOMPLETE');
    }
    for (const r of [...today.current,...today.previous]) {
      if (!r || r.day < from || r.day > date) continue;
      if (r.kind === 'summary' && [stock,'GLOBAL'].includes(r.entity)) include(r,r.entity+'.summary',report);
      else if (r.day === date && ((r.kind === 'stock' && r.entity === stock)
        || (r.kind === 'market' && r.entity === 'GLOBAL')
        || (r.kind === 'sector' && sector && r.entity === sector))) include(r,r.kind,report);
    }
  }
  if (previous) {
    for (const [kind,entity] of [['market','GLOBAL'],['stock',stock]]) {
      const prior = await read(kind,'history',{entity,kind,from:previous,to:previous});
      if (!prior) continue;
      check(Array.isArray(prior.items) && prior.items.length <= 60);
      if (prior.itemsNext !== null) gap(kind,'MI_TRUNCATED');
      const seen = new Set();
      for (const r of prior.items) {
        check(r?.entity === entity && r.day === previous, 'MI_ASOF');
        if (r.slot !== 'daily' || seen.has(r.source) || utc(r.inserted) > asOf || utc(r.available) > asOf) continue;
        seen.add(r.source);
        include({...r,kind},kind,report);
      }
    }
    for (const entity of [stock,'INDEX.KOSPI','INDEX.KOSDAQ']) {
      const chart = await read(entity,'chart',{entity,from,to:previous,interval:'1d'});
      if (!chart) continue;
      check(Array.isArray(chart.items) && chart.items.length <= 60);
      if (chart.itemsNext !== null) gap(entity,'MI_TRUNCATED');
      const bars = [];
      for (const r of chart.items) {
        check(r?.kind === 'series' && r.entity === entity && days.includes(r.day), 'MI_ASOF');
        const bar = include(r,entity,candle);
        if (bar) bars.push(bar);
      }
      bars.sort((a,b) => a.day.localeCompare(b.day));
      check(new Set(bars.map(b => b.day)).size === bars.length,'MI_AMBIGUOUS');
      const last = bars.at(-1);
      if (last?.day !== previous) continue;
      const calendars = new Map(chart.items.map(r => [r.id,r.payload?.session]));
      if (!bars.some(b => calendars.get(b.id) != null)) {
        // Legacy charts without calendar metadata support only local averages.
        indicators[entity] = {response:'local_only'};
        for (const point of averages(bars, days)) add(point);
        continue;
      }
      if (!calendars.get(last.id)) {
        indicators[entity] = {response:'unverified'};
        continue;
      }
      const view = await read(entity+'.indicators','indicators',{entity,source:last.source,
        provider:last.provider,origin:last.origin,priceBasis:last.basis,from:previous,to:previous});
      const result = priorIndicators(view,bars,calendars,days,asOf);
      indicators[entity] = result.status;
      for (const point of result.points) add(point);
    }
  }
  // Preserve microseconds at the current/last-known boundary.
  const floor = new Date(Date.parse(asOf) - maxAgeMs).toISOString().slice(0,23) + asOf.slice(23);
  const fresh = r => r.day === date && r.captured >= floor;
  const company = r => r.entity === stock && ['stock','summary'].includes(r.kind)
    && r.facts.some(f => !f.section || f.section === 'company');
  const lastBar = r => r.kind === 'candle' && r.entity === stock && r.day === previous;
  // A last-known company report can bridge one actual session, including weekends.
  const recent = r => r.day >= (previous ?? date) && kstDate(Date.parse(r.captured)) >= (previous ?? date);
  const anchor = evidence.find(lastBar) ?? evidence.find(r => company(r) && recent(r));
  const dimensions = {market:r => r.kind === 'market' || r.entity === 'GLOBAL' || r.entity.startsWith('INDEX.'),
    sector:r => r.kind === 'sector' || r.facts.some(f => f.section === 'sector'), tickerReport:company,
    summaries:r => r.kind === 'summary' && r.day < date, candles:lastBar,
    indicators:r => r.kind === 'indicator' && r.entity === stock};
  const missing = Object.keys(dimensions).filter(k => !evidence.some(dimensions[k]));
  for (const row of evidence) row.freshness = fresh(row) ? 'current' : 'last_known';
  const lastKnown = Object.keys(dimensions).filter(k => !missing.includes(k)
    && !evidence.some(r => dimensions[k](r) && fresh(r)));
  const global = evidence.filter(r => r.entity === 'GLOBAL' && fresh(r));
  const currentGlobal = !today ? 'unavailable' : !global.length ? 'missing'
    : global.some(r => r.quality === 'partial') || gaps.collection || gaps.reports ? 'partial' : 'present';
  const coverage = {currentGlobal,indicators,mode:'cumulative-v1', calendarVersion, anchor:anchor?.id ?? null, missing,lastKnown,gaps};
  if (!anchor) {
    const reason = gaps[stock] ?? gaps.reports ?? gaps.stock ?? gaps[stock+'.summary']
      ?? ([stock,'stock',stock+'.summary'].some(k => future.has(k)) ? 'MI_FUTURE' : null);
    const error = new PaperError(reason ?? (evidence.some(company) ? 'MI_STALE_TICKER' : 'MI_NO_TICKER_EVIDENCE'));
    // Only the offline audit needs this. Never include rejected facts in a model request.
    error.coverage = coverage;
    error.afterCutoff = [...future];
    throw error;
  }
  return {evidence,coverage};
}
