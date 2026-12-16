import {collectMarketIntelligenceSlot, intradayIndicatorIds} from './collect_market_intelligence_slot.mjs';
import {INDICATORS} from './collect_market_intelligence_macro.mjs';
import {capturePhase, matchesCapturedVersion, captureConstants} from './market_intelligence_capture.mjs';
import {MI_RUNS, MI_RECEIPTS, MI_EVIDENCE, MI_SUMMARIES} from './market_intelligence_tables.mjs';

const success = status => ['changed', 'no_change'].includes(status);

export function previousSource(read, runs, source, start, end, ids) {
  for (const run of runs) {
    if (run.source !== source || !success(run.status) || run.error_code || run.reconstructed
        || run.lateness_status !== 'on_time' || run.phase !== capturePhase(new Date(start).toISOString())
        || !(Date.parse(run.started_at) >= start && Date.parse(run.captured_at) >= Date.parse(run.started_at)
          && Date.parse(run.captured_at) <= end) || !run.receipt_ids?.length) continue;
    const receipts = run.receipt_ids.flatMap(id => read(MI_RECEIPTS, {id: 'eq.' + id}));
    if (receipts.length !== run.receipt_ids.length) continue;
    const evidence = [];
    for (const receipt of receipts) {
      const [row] = read(MI_EVIDENCE, {id: 'eq.' + receipt.source_version_id});
      if (!row || receipt.run_id !== run.id || row.content_hash !== receipt.content_sha256
          || row.evidence_id !== receipt.evidence_id || !matchesCapturedVersion(row)
          || !(Date.parse(receipt.captured_at) >= Date.parse(run.started_at)
            && Date.parse(receipt.captured_at) <= Date.parse(receipt.available_at)
            && Date.parse(receipt.available_at) <= Date.parse(run.captured_at))) break;
      evidence.push(row);
    }
    if (evidence.length !== receipts.length) continue;
    if (source === 'official_sources' ? run.dart_status !== 'success'
        || !ids.every(id => evidence.some(row => row.series_id === id && Number.isFinite(row.indicator.value)))
      : !evidence.every(row => row.kind === 'perplexity_search')) continue;
    return {status: run.status, run, evidence, receipts};
  }
}

export async function hourly({store, session, slotHour, env, clock, fetcher}) {
  const start = Date.parse(session.date + 'T00:00:00+09:00') + slotHour * 3600000;
  const end = Math.min(+clock(), start + captureConstants.maxSlotDelayMs);
  const ids = slotHour >= 16 ? Object.keys(INDICATORS) : intradayIndicatorIds;
  const runs = await store(MI_RUNS, {ticker: 'eq.010060', report_date: 'eq.' + session.date,
    scheduled_slot_kst: 'eq.' + slotHour, order: 'started_at.desc'});
  const [official, search] = await store.localRead(read => ['official_sources', 'perplexity_search']
    .map(source => previousSource(read, runs, source, start, end, ids)));
  if (official && search) {
    const pair = [official.run.id, search.run.id].join();
    if (runs.some(run => run.source === 'luna_summary' && run.source_run_ids?.join() === pair
        && run.status === 'skipped_no_change')) return 'already_run';
    const summaries = await store(MI_SUMMARIES, {ticker: 'eq.010060'});
    const evidence = new Set([...official.receipts, ...search.receipts].map(row => row.evidence_id));
    const ready = Math.max(Date.parse(official.run.captured_at), Date.parse(search.run.captured_at));
    if (summaries.some(row => row.evidence_ids?.length && row.evidence_ids.every(id => evidence.has(id))
        && Date.parse(row.as_of) >= ready && Date.parse(row.generated_at) >= Date.parse(row.as_of)
        && Date.parse(row.generated_at) <= +clock()
        && (row.source_run_ids ? row.source_run_ids.join() === pair
          : runs.some(run => run.source === 'luna_summary' && run.status === 'saved'
            && run.captured_at === row.generated_at && Date.parse(run.started_at) >= ready)))) return 'already_run';
  }
  const result = await collectMarketIntelligenceSlot({
    store, session, slotHour, clock, fetcher, resume: {official, search},
    dartBeginDate: new Date(Date.parse(session.date) - 7 * 86400000).toISOString().slice(0, 10),
    fredKey: env.FRED_API_KEY, dartKey: env.DART_API_KEY, dartCorpCode: env.DART_CORP_CODE_010060,
    searchKey: env.PERPLEXITY_API_KEY, summaryKey: env.OPENAI_API_KEY,
  });
  if (!success(result.official.status) || !success(result.search.status)
      || !result.search.receipts?.length || result.summary.status === 'failed') return 'incomplete';
  return result.summary.status;
}
