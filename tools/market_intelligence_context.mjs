import {eligibleStatement, micros} from './point_b_cutoff.mjs';
import {timestamp} from '../dashboard/swing/policy-lab/runtime/v3-market.mjs';
import {companyAvailability, kstDate, macroTimeline, monthStart} from '../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {hasCaptureProvenance, verifiedRead, MACRO, REPORTS} from './market_intelligence_tables.mjs';

// Hosted stores have their own schema. Keep SQLite out of that import path.
export async function withVerifiedMarketRead(store, operation, cutoff = Date.now(), options) {
  if (!store.localRead) return operation(store);
  const {verifiedMarketStore} = await import('./local_market_intelligence_intake.mjs');
  return store.localRead(async read => operation(await verifiedMarketStore(read, cutoff, options)));
}

export async function marketIntelligenceEvidence(store, input) {
  return withVerifiedMarketRead(store, read => readEvidence(read, input),
    input.cutoff == null ? Date.now() : timestamp(input.cutoff));
}

async function readEvidence(store, {start, end, ticker, cutoff}, localExact = false) {
  const range = (first, last) => '(report_date.gte.' + first + ',report_date.lte.' + last + ')';
  const readMacro = async () => {
    const rows = [];
    const limit = 300;
    for (let offset = 0; ; offset += limit) {
      const batch = await store(MACRO, {and: range(monthStart(start), end), phase: 'eq.preopen',
        ...(cutoff && !localExact ? {available_at: 'lte.' + cutoff} : {}),
        select: 'report_date,phase,captured_at,available_at,indicators,executive_summary',
        order: 'report_date.asc,captured_at.asc,stage.asc', limit, offset});
      rows.push(...batch);
      if (batch.length < limit) return rows;
    }
  };
  const [rows, reports] = await Promise.all([
    readMacro(),
    store(REPORTS, {ticker: 'eq.' + ticker, and: range(start, end), phase: 'eq.preopen',
      select: 'ticker,report_date,collected_at,available_at,sourceClass,intakeId,phase,provider,sections', order: 'report_date.asc', limit: 371}),
  ]);
  if (store[verifiedRead]) return {rows, reports};
  const legacy = row => !hasCaptureProvenance(row);
  return {rows: rows.filter(legacy), reports: reports.filter(legacy)};
}

export async function marketIntelligenceContext(store, ticker, asOf, frozen) {
  const at = typeof asOf === 'string' ? timestamp(asOf) : +asOf;
  const date = kstDate(at);
  const query = {start: date, end: date, ticker, cutoff: frozen?.asOf ?? new Date(at).toISOString()};
  let {rows, reports} = frozen && store.localRead
    ? await withVerifiedMarketRead(store, read => readEvidence(read, query, true), at, {rejectInvalidSummary:true})
    : await marketIntelligenceEvidence(store, query);
  if (frozen) {
    // SQLite compares timestamp text. Filter the bounded date range by instant
    // before the millisecond timeline selects a row or discards its metadata.
    rows = rows.filter(row => {
      const available = micros(row.available_at);
      const summary = row.executive_summary;
      return micros(row.captured_at) <= available && available <= frozen.us
        && row.indicators?.every(item => item.status !== 'current'
          || micros(item.availableAt) <= available && eligibleStatement(item, available))
        && (!summary || micros(summary.generatedAt) <= available
          && summary.items?.every(item => eligibleStatement(item, micros(summary.generatedAt))));
    }).sort((a, b) => micros(b.available_at) - micros(a.available_at));
    reports = reports.filter(row => {
      const collected = micros(row.collected_at);
      const available = micros(companyAvailability(row));
      return collected <= available && available <= frozen.us
        && row.sections?.every(section => !section.summary || eligibleStatement(section, collected));
    });
  }
  return macroTimeline(rows, reports)(at, ticker);
}

export function missingMacroSchema(error) {
  return error?.message === 'Supabase Data API returned HTTP 404.';
}
