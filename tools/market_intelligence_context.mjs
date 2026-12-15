import {timestamp} from '../dashboard/swing/policy-lab/runtime/v3-market.mjs';
import {kstDate, macroTimeline, monthStart} from '../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {hasCaptureProvenance, verifiedRead, MACRO, REPORTS} from './market_intelligence_tables.mjs';

// Hosted stores have their own schema. Keep SQLite out of that import path.
export async function withVerifiedMarketRead(store, operation, cutoff = Date.now()) {
  if (!store.localRead) return operation(store);
  const {verifiedMarketStore} = await import('./local_market_intelligence_intake.mjs');
  return store.localRead(async read => operation(await verifiedMarketStore(read, cutoff)));
}

export async function marketIntelligenceEvidence(store, input) {
  return withVerifiedMarketRead(store, read => readEvidence(read, input),
    input.cutoff == null ? Date.now() : timestamp(input.cutoff));
}

async function readEvidence(store, {start, end, ticker, cutoff}) {
  const range = (first, last) => '(report_date.gte.' + first + ',report_date.lte.' + last + ')';
  const readMacro = async () => {
    const rows = [];
    const limit = 300;
    for (let offset = 0; ; offset += limit) {
      const batch = await store(MACRO, {and: range(monthStart(start), end), phase: 'eq.preopen',
        ...(cutoff ? {available_at: 'lte.' + cutoff} : {}),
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

export async function marketIntelligenceContext(store, ticker, asOf) {
  const at = typeof asOf === 'string' ? timestamp(asOf) : +asOf;
  const date = kstDate(at);
  const {rows, reports} = await marketIntelligenceEvidence(store,
    {start: date, end: date, ticker, cutoff: new Date(at).toISOString()});
  return macroTimeline(rows, reports)(at, ticker);
}

export function missingMacroSchema(error) {
  return error?.message === 'Supabase Data API returned HTTP 404.';
}
