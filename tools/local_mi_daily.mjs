import {kstDate} from '../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {collectMacro, INDICATORS} from './collect_market_intelligence_macro.mjs';
import {collectMarketIntelligence} from './collect_market_intelligence.mjs';
import {collectCloses} from './collect_market_intelligence_closes.mjs';
import {withVerifiedMarketRead} from './market_intelligence_context.mjs';
import {MACRO, REPORTS, DAILY_MACRO, DAILY_REPORTS, hasCaptureProvenance} from './market_intelligence_tables.mjs';

const quiet = () => {};
const supported = row => row && !row.synthetic && !row.reconstructed && !row.historicalOnly
  && !row.failed && !row.partial && !row.backfilled
  && !['failed', 'partial', 'backfilled'].includes(row.status) && !['retrospective', 'backfill'].includes(row.mode)
  && !['fixture', 'synthetic', 'restored', 'backfill'].includes(row.sourceClass);
const cited = (section, at) => section?.summary?.trim() && section.sources?.some(source =>
  source.url?.startsWith('https://') && supported(source)
  && ['publishedAt','availableAt','lastUpdatedAt','capturedAt'].every(key =>
    source[key] == null || Date.parse(source[key]) <= Date.parse(at)));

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
      if (row.report_date !== session.date || kstDate(Date.parse(at)) !== session.date
          || (!allowLate && Date.parse(at) >= cutoff)) throw new Error('outside_window');
      row.available_at = at;
      row.stage = !macro ? 'briefing' : row.executive_summary ? 'summary' : 'numbers';
      if (!macro && !row.sections.some(section => cited(section, at))) throw new Error('missing_sources');
      const saved = await store(target, {...query, ...(!macro && {on_conflict: 'ticker,report_date,phase,collected_at'})},
        {...options, body: row, prefer: 'resolution=ignore-duplicates,return=representation'});
      if (!saved.length) throw new Error('daily_conflict');
      return saved;
    }
    const filter = {report_date: 'eq.' + session.date, ...(!macro && {ticker: query.ticker})};
    const now = +clock();
    const validTime = at => Date.parse(at) <= now && kstDate(Date.parse(at)) === session.date;
    const legacy = await withVerifiedMarketRead(store, read => read(table, filter), now);
    const rows = [...await store(target, filter), ...legacy].filter(row => {
      const at = macro ? row.captured_at : row.collected_at;
      return supported(row) && validTime(at) && (!row.available_at || validTime(row.available_at)
          && Date.parse(row.available_at) >= Date.parse(at)
          && (row.phase !== 'preopen' || Date.parse(row.available_at) < cutoff))
        && (row.phase === 'preopen' ? Date.parse(at) < cutoff : allowLate && row.phase === 'late' && Date.parse(at) >= cutoff);
    });
    if (!macro) return rows.filter(row => !hasCaptureProvenance(row) && row.provider === 'Perplexity'
      && row.sections?.some(section => cited(section, row.collected_at)));
    const indicators = new Map();
    let summary;
    for (const row of rows.sort((a, b) => a.captured_at.localeCompare(b.captured_at))) {
      for (const item of row.indicators ?? []) {
        if (!Object.hasOwn(INDICATORS, item.id) || item.source !== 'FRED' || item.vintage
            || !Number.isFinite(item.value) || !validTime(item.capturedAt)
            || Date.parse(item.capturedAt) > Date.parse(row.captured_at)
            || (item.availableAt && !(Date.parse(item.availableAt) <= Date.parse(row.available_at ?? row.captured_at)))
            || !supported(item) || !['current', 'stale'].includes(item.status)
            || !/^\d{4}-\d{2}-\d{2}$/.test(item.observationDate) || item.observationDate >= session.date
            || (item.status === 'current' && INDICATORS[item.id][3] && item.observationDate !== session.usSession)
            || (item.status === 'stale' && indicators.get(item.id)?.status === 'current')) continue;
        indicators.set(item.id, item);
      }
      const candidate = row.executive_summary;
      if (candidate?.provider === 'Perplexity' && validTime(candidate.generatedAt)
          && Date.parse(candidate.generatedAt) <= Date.parse(row.captured_at)
          && candidate.items?.some(item => item.text?.trim() && (item.sources?.length || item.indicatorIds?.length)))
        summary = candidate;
    }
    if (!envFred && !Object.keys(INDICATORS).every(id => indicators.get(id)?.status === 'current'))
      throw new Error('missing_fred_config');
    return [{indicators: Object.keys(INDICATORS).flatMap(id => indicators.get(id) ?? []), executive_summary: summary}];
  };
}

export async function daily({store, session, allowLate, env, clock, fetcher}) {
  const args = {store: dailyStore(store, session, allowLate, clock, env.FRED_API_KEY?.trim()), session, allowLate,
    clock, fetcher, log: quiet, key: env.PERPLEXITY_API_KEY?.trim() || null};
  const results = await Promise.allSettled([
    collectMacro({...args, fredKey: env.FRED_API_KEY?.trim() || null}),
    collectMarketIntelligence(args),
    collectCloses({...args, store}),
  ]);
  return Object.fromEntries(['macro', 'reports', 'closes'].map((name, i) => [name,
    results[i].status === 'rejected' ? 'failed'
      : i === 0 && results[i].value.indicators.some(item => item.status !== 'current') ? 'partial' : 'covered']));
}
