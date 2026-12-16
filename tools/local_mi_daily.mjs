import {timestamp as parseTimestamp} from '../dashboard/swing/policy-lab/runtime/v3-market.mjs';
import {kstDate} from '../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {collectMacro, INDICATORS} from './collect_market_intelligence_macro.mjs';
import {collectMarketIntelligence} from './collect_market_intelligence.mjs';
import {collectCloses} from './collect_market_intelligence_closes.mjs';
import {withVerifiedMarketRead} from './market_intelligence_context.mjs';
import {MACRO, REPORTS, DAILY_MACRO, DAILY_REPORTS, hasCaptureProvenance} from './market_intelligence_tables.mjs';

// Local receipts have millisecond precision. Do not floor a later citation into the cutoff.
const timestamp = value => /[.,]\d{4}/.test(value) ? NaN : parseTimestamp(value);
const quiet = () => {};
const supported = row => row && !row.synthetic && !row.reconstructed && !row.historicalOnly
  && !row.failed && !row.partial && !row.backfilled
  && !['failed', 'partial', 'backfilled'].includes(row.status) && !['retrospective', 'backfill'].includes(row.mode)
  && !['fixture', 'synthetic', 'restored', 'backfill'].includes(row.sourceClass);
function eligible(item, limit) {
  if (!supported(item) || !Number.isFinite(limit)) return false;
  const available = item.availableAt == null ? limit : timestamp(item.availableAt);
  return available <= limit && ['publishedAt','lastUpdatedAt','capturedAt','observedAt','generatedAt']
    .every(key => item[key] == null || timestamp(item[key]) <= available);
}

function validSource(source, at) {
  if (!eligible(source, at)) return false;
  try {
    const url = new URL(source.url);
    return url.protocol === 'https:' && !url.username && !url.password
      && (source.date == null || (/^\d{4}-\d{2}-\d{2}$/.test(source.date)
        && new Date(source.date).toJSON()?.slice(0,10) === source.date && source.date <= kstDate(at)));
  } catch { return false; }
}

const validateSource = started => raw => validSource({...raw,
  publishedAt:raw.published_at ?? raw.publishedAt, lastUpdatedAt:raw.last_updated ?? raw.lastUpdatedAt,
  capturedAt:raw.captured_at ?? raw.capturedAt, availableAt:raw.available_at ?? raw.availableAt}, +started);

export function validBriefing(row) {
  const at = timestamp(row.collected_at);
  return row.provider === 'Perplexity' && !hasCaptureProvenance(row) && supported(row)
    && Array.isArray(row.sections) && row.sections.some(section => section?.summary?.trim())
    && row.sections.every(section => eligible(section, at) && Array.isArray(section.sources)
      && (section.summary?.trim() ? section.sources.length > 0 : !section.sources.length)
      && section.sources.every(source => validSource(source, timestamp(section.availableAt ?? row.collected_at))));
}

export function validExecutive(row) {
  const summary = row.executive_summary;
  const at = timestamp(summary?.generatedAt);
  return supported(row) && summary?.provider === 'Perplexity' && eligible(summary, timestamp(row.captured_at))
    && Number.isFinite(at) && kstDate(at) === row.report_date
    && Array.isArray(summary.items) && summary.items.length > 0 && summary.items.every(item => {
      const sources = item?.sources ?? [], ids = item?.indicatorIds ?? [];
      return eligible(item, at) && item.text?.trim() && Array.isArray(sources) && Array.isArray(ids)
        && (sources.length || ids.length)
        && sources.every(source => validSource(source, timestamp(item.availableAt ?? summary.generatedAt)))
        && ids.every(id => Object.hasOwn(INDICATORS,id) && row.indicators?.some(i =>
          i.id === id && i.source === 'FRED' && !i.vintage && Number.isFinite(i.value)
          && ['current','stale'].includes(i.status) && i.observationDate < row.report_date
          && timestamp(i.capturedAt) <= at && eligible(i, timestamp(item.availableAt ?? summary.generatedAt))));
    });
}

// Shared by the local skip decision and the read-only date/phase audit.
export function dailyCoverage(rows, session, now, allowLate, macro) {
  const cutoff = Math.min(Date.parse(session.marketOpen), Date.parse(session.date + 'T09:00:00+09:00'));
  const validTime = at => timestamp(at) <= now && kstDate(timestamp(at)) === session.date;
  const candidates = rows.filter(row => {
    const at = macro ? row.captured_at : row.collected_at;
    return row.report_date === session.date && supported(row) && validTime(at)
      && (row.available_at == null || validTime(row.available_at) && timestamp(row.available_at) >= timestamp(at)
        && (row.phase !== 'preopen' || timestamp(row.available_at) < cutoff))
      && (row.phase === 'preopen' ? timestamp(at) < cutoff : allowLate && row.phase === 'late' && timestamp(at) >= cutoff);
  });
  if (!macro) return candidates.filter(validBriefing);
  const indicators = new Map();
  let summary;
  for (const row of candidates.sort((a,b) => timestamp(a.captured_at) - timestamp(b.captured_at))) {
    for (const item of row.indicators ?? []) {
      if (!Object.hasOwn(INDICATORS, item.id) || item.source !== 'FRED' || item.vintage
          || !Number.isFinite(item.value) || !validTime(item.capturedAt)
          || !eligible(item, timestamp(row.captured_at)) || !['current', 'stale'].includes(item.status)
          || !/^\d{4}-\d{2}-\d{2}$/.test(item.observationDate) || item.observationDate >= session.date
          || (item.status === 'current' && INDICATORS[item.id][3] && item.observationDate !== session.usSession)
          || (item.status === 'stale' && indicators.get(item.id)?.status === 'current')) continue;
      indicators.set(item.id, item);
    }
    if (validExecutive(row)) summary = row.executive_summary;
  }
  return [{indicators: Object.keys(INDICATORS).flatMap(id => indicators.get(id) ?? []), executive_summary: summary}];
}

// Combine valid legacy coverage and new editorial rows only for the daily collector.
// Never add a third projection to the immutable publication or weaken as-of reads.
function dailyStore(store, session, allowLate, clock, envFred) {
  const cutoff = Math.min(Date.parse(session.marketOpen), Date.parse(session.date + 'T09:00:00+09:00'));
  return async (table, query, options) => {
    if (![MACRO, REPORTS].includes(table)) return store(table, query, options);
    const macro = table === MACRO;
    const target = macro ? DAILY_MACRO : DAILY_REPORTS;
    if (options) {
      const row = JSON.parse(options.body);
      const at = row.captured_at ?? row.collected_at;
      if (row.report_date !== session.date || !(timestamp(at) <= +clock()) || kstDate(timestamp(at)) !== session.date
          || (!allowLate && Date.parse(at) >= cutoff)) throw new Error('outside_window');
      row.available_at = at;
      row.stage = !macro ? 'briefing' : row.executive_summary ? 'summary' : 'numbers';
      if (macro ? row.executive_summary && !validExecutive(row) : !validBriefing(row)) throw new Error('missing_sources');
      const saved = await store(target, {...query, ...(!macro && {on_conflict: 'ticker,report_date,phase,collected_at'})},
        {...options, body: row, prefer: 'resolution=ignore-duplicates,return=representation'});
      if (!saved.length) throw new Error('daily_conflict');
      return saved;
    }
    const filter = {report_date: 'eq.' + session.date, ...(!macro && {ticker: query.ticker})};
    const now = +clock();
    const legacy = await withVerifiedMarketRead(store, read => read(table, filter), now);
    const covered = dailyCoverage([...await store(target, filter), ...legacy], session, now, allowLate, macro);
    if (macro && !envFred && covered[0].indicators.filter(i => i.status === 'current').length !== Object.keys(INDICATORS).length)
      throw new Error('missing_fred_config');
    return covered;
  };
}

export async function daily({store, session, allowLate, env, clock, fetcher}) {
  const args = {store: dailyStore(store, session, allowLate, clock, env.FRED_API_KEY?.trim()), session, allowLate,
    clock, fetcher, validateSource, log: quiet, key: env.PERPLEXITY_API_KEY?.trim() || null};
  const results = await Promise.allSettled([
    collectMacro({...args, fredKey: env.FRED_API_KEY?.trim() || null}),
    collectMarketIntelligence(args),
    collectCloses({...args, store}),
  ]);
  return Object.fromEntries(['macro', 'reports', 'closes'].map((name, i) => [name,
    results[i].status === 'rejected' ? 'failed'
      : i === 0 && results[i].value.indicators.some(item => item.status !== 'current') ? 'partial' : 'covered']));
}
