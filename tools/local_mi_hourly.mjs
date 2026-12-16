import {validEvidenceAt} from './market_intelligence_preopen.mjs';
import {collectMarketIntelligenceSlot, intradayIndicatorIds} from './collect_market_intelligence_slot.mjs';
import {INDICATORS} from './collect_market_intelligence_macro.mjs';
import {summaryDecision, capturePhase, matchesCapturedVersion, captureConstants} from './market_intelligence_capture.mjs';
import {MI_RUNS, MI_RECEIPTS, MI_EVIDENCE, MI_SUMMARIES} from './market_intelligence_tables.mjs';

const success = status => ['changed', 'no_change'].includes(status);

function slotRuns(runs, source, start, end) {
  const phase = capturePhase(new Date(start).toISOString());
  return runs.filter(run => run.source === source && !run.reconstructed && !run.synthetic && !run.backfilled
    && run.lateness_status === 'on_time' && run.phase === phase
    && Date.parse(run.started_at) >= start && Date.parse(run.captured_at) >= Date.parse(run.started_at)
    && Date.parse(run.captured_at) <= end)
    .sort((a,b) => Date.parse(b.started_at) - Date.parse(a.started_at) || a.id.localeCompare(b.id));
}

export function previousSource(read, runs, source, start, end, ids, partial = false) {
  const candidates = slotRuns(runs,source,start,end);
  for (const run of candidates) {
    if (partial ? !['partial','failed'].includes(run.status) : !success(run.status) || run.error_code) continue;
    const reused = run.reused_receipt_ids ?? [];
    if (!Array.isArray(run.receipt_ids) || !Array.isArray(reused)) continue;
    let invalid = false;
    const receipts = [], evidence = [];
    const receiptIds = [...run.receipt_ids, ...reused];
    if (new Set(receiptIds).size !== receiptIds.length) continue;
    for (const id of receiptIds) {
      const [receipt] = read(MI_RECEIPTS, {id: 'eq.' + id});
      const owner = reused.includes(id) ? candidates.find(r => r.id === receipt?.run_id
        && r.receipt_ids?.includes(id) && Date.parse(r.captured_at) <= Date.parse(run.started_at)) : run;
      const [row] = receipt ? read(MI_EVIDENCE, {id:'eq.' + receipt.source_version_id}) : [];
      if (!owner || receipt?.run_id !== owner.id || !validEvidenceAt(row,receipt,run.report_date,Date.parse(owner.captured_at))
          || !matchesCapturedVersion(row) || !(Date.parse(receipt.captured_at) >= Date.parse(owner.started_at))) {
        invalid = true;
        break;
      }
      if (partial && row.kind === 'official_macro' && row.indicator.status !== 'current') continue;
      receipts.push(receipt);
      evidence.push(row);
    }
    if (invalid) continue;
    if (source === 'official_sources') {
      const dart = run.dart_run_id ? candidates.find(r => r.id === run.dart_run_id) : run;
      const dartOK = run.dart_status === 'success' && dart?.dart_status === 'success'
        && dart.dart_captured_at === run.dart_captured_at
        && Date.parse(dart.dart_captured_at) >= Date.parse(dart.started_at)
        && Date.parse(dart.dart_captured_at) <= Date.parse(dart.captured_at);
      if (run.dart_status === 'success' && !dartOK) continue;
      const complete = dartOK && ids.every(id => evidence.some(row => row.series_id === id
        && row.indicator?.status === 'current' && Number.isFinite(row.indicator.value)));
      if (partial ? !dartOK && !evidence.length : !complete) continue;
    } else if (!evidence.length || !evidence.every(row => row.kind === 'perplexity_search')) continue;
    return {status:run.status, run, evidence, receipts};
  }
}

// The audit and the paid-call gate must accept the same successful retry, independent of SQL order.
export function hourlyCoverage(read, runs, start, end, ids) {
  const official = previousSource(read,runs,'official_sources',start,end,ids);
  const search = previousSource(read,runs,'perplexity_search',start,end,ids);
  if (!official || !search) {
    const partial = official ? undefined : previousSource(read,runs,'official_sources',start,end,ids,true);
    return {official,search,partial};
  }
  const pair = [official.run.id, search.run.id].join();
  const ready = Math.max(Date.parse(official.run.captured_at), Date.parse(search.run.captured_at));
  const linked = runs.filter(run => run.source === 'luna_summary' && !run.error_code
    && Date.parse(run.started_at) >= ready && Date.parse(run.started_at) <= end
    && run.source_run_ids?.join() === pair);
  const evidence = new Set([...official.receipts,...search.receipts].map(r => r.evidence_id));
  const summaries = read(MI_SUMMARIES,{ticker:'eq.010060'});
  const saved = summaries.some(row => !row.reconstructed && !row.synthetic && !row.backfilled && row.evidence_ids?.length
    && row.evidence_ids.every(id => evidence.has(id))
    && Date.parse(row.as_of) >= ready && Date.parse(row.generated_at) >= Date.parse(row.as_of)
    && Date.parse(row.generated_at) <= end
    && (row.source_run_ids ? row.source_run_ids.join() === pair
      : linked.some(run => run.status === 'saved' && run.captured_at === row.generated_at
        && (!run.summary_id || run.summary_id === row.id))));
  const skipped = !summaryDecision({slotHour:official.run.scheduled_slot_kst,
    meaningfulChangeCount:official.run.meaningful_change_count + search.run.meaningful_change_count})
    && linked.some(run => run.status === 'skipped_no_change');
  return {official,search,saved,skipped};
}

export async function hourly({store, session, slotHour, env, clock, fetcher}) {
  const start = Date.parse(session.date + 'T00:00:00+09:00') + slotHour * 3600000;
  const end = Math.min(+clock(), start + captureConstants.maxSlotDelayMs);
  const ids = slotHour >= 16 ? Object.keys(INDICATORS) : intradayIndicatorIds;
  const runs = await store(MI_RUNS, {ticker: 'eq.010060', report_date: 'eq.' + session.date,
    scheduled_slot_kst: 'eq.' + slotHour, order: 'started_at.desc'});
  const resume = await store.localRead(read => hourlyCoverage(read,runs,start,end,ids));
  if (resume.saved || resume.skipped) return 'already_run';
  const result = await collectMarketIntelligenceSlot({
    store, session, slotHour, clock, fetcher, resume,
    dartBeginDate: new Date(Date.parse(session.date) - 7 * 86400000).toISOString().slice(0, 10),
    fredKey: env.FRED_API_KEY, dartKey: env.DART_API_KEY, dartCorpCode: env.DART_CORP_CODE_010060,
    searchKey: env.PERPLEXITY_API_KEY, summaryKey: env.OPENAI_API_KEY,
  });
  if (!success(result.official.status) || !success(result.search.status)
      || !result.search.receipts?.length || !['saved','skipped_no_change'].includes(result.summary.status)) return 'incomplete';
  return result.summary.status;
}
