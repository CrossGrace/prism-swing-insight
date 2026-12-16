import {readFile} from 'node:fs/promises';
import {pathToFileURL} from 'node:url';
import {randomUUID} from 'node:crypto';
import {marketIntelligenceStore} from './local_market_intelligence_store.mjs';
import {INDICATORS} from './collect_market_intelligence_macro.mjs';
import {
  maybeSummarize, recordRun, runOfficialCapture, runPerplexityCapture,
} from './market_intelligence_capture.mjs';
import {createObservedPreopenSnapshot, validEvidenceAt} from './market_intelligence_preopen.mjs';

export const intradayIndicatorIds = ['NASDAQCOM', 'SP500', 'DEXKOUS', 'DGS2', 'DGS10', 'VIXCLS', 'DFEDTARU'];
const iso = value => new Date(value).toISOString();
const kstDate = value => {
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Seoul', year: 'numeric', month: '2-digit', day: '2-digit',
  }).formatToParts(new Date(value));
  const fields = Object.fromEntries(parts.map(({type, value: part}) => [type, part]));
  return fields.year + '-' + fields.month + '-' + fields.day;
};
const shiftDate = (day, amount) => new Date(Date.parse(day + 'T00:00:00Z') + amount * 86_400_000)
  .toISOString().slice(0, 10);

function safeSummaryError(error) {
  const message = typeof error?.message === 'string' ? error.message : '';
  const match = message.match(/^(missing_openai_key|openai_http_\d+|openai_incomplete|no_asof_evidence|invalid_summary_[a-z]+)$/);
  if (match) return match[1];
  return error?.name === 'TimeoutError' ? 'timeout' : 'summary_provider_error';
}

function evidenceAtLatestReceipt(result) {
  const receipts = new Map((result.receipts ?? []).map(item => [item.source_version_id, item]));
  return (result.evidence ?? []).map(row => {
    const receipt = receipts.get(row.id);
    return receipt ? {
      ...row, captured_at: receipt.captured_at, available_at: receipt.available_at,
      published_at: receipt.published_at, last_updated_at: receipt.last_updated_at,
    } : row;
  });
}

export async function collectMarketIntelligenceSlot({
  store, session, slotHour, fredKey, dartKey, dartCorpCode,
  dartBeginDate = session?.date, dartEndDate = session?.date,
  searchKey, searchQuery = 'OCI Holdings 010060 official filing earnings solar polysilicon policy',
  searchType = 'web', summaryKey, summaryPolicy = 'optimized', indicatorIds,
  fetcher = fetch, searchFetcher = fetcher, officialFetcher = fetcher, summaryFetcher = fetcher,
  clock = () => new Date(), summarize = true, runIds, dispatch, resume = {},
}) {
  if (typeof store !== 'function') throw new Error('missing_local_store');
  if (slotHour === 8 && Object.keys(resume).length) throw new Error('invalid_resume');
  const selectedIndicators = indicatorIds ?? (slotHour === 8 || slotHour >= 16
    ? Object.keys(INDICATORS) : intradayIndicatorIds);
  const [official, search] = await Promise.all([
    resume.official ?? runOfficialCapture({
      store, session, slotHour, dispatch, fredKey, dartKey, dartCorpCode, partial:resume.partial,
      dartBeginDate, dartEndDate, indicatorIds: selectedIndicators, runId: runIds?.official, fetcher: officialFetcher, clock,
    }),
    resume.search ?? runPerplexityCapture({
      store, session, slotHour, dispatch, key: searchKey, query: searchQuery,
      searchType, runId: runIds?.search, fetcher: searchFetcher, clock,
    }),
  ]);
  const preopen = slotHour === 8
    ? await createObservedPreopenSnapshot({store, session, slotHour, searchRun: search, officialRun: official, intakeId: dispatch?.intakeId, clock})
    : null;

  if (!summarize) return {
    session_date: session?.date ?? null, slot_hour_kst: slotHour,
    official, search, preopen, summary: {status: 'disabled', summary: null},
  };

  const meaningfulChangeCount = (official.run?.meaningful_change_count ?? 0) + (search.run?.meaningful_change_count ?? 0);
  const summaryEvidence = [...evidenceAtLatestReceipt(official), ...evidenceAtLatestReceipt(search)];
  const summaryStartedAt = iso(clock());
  let summaryResult = {status: 'skipped_no_change', summary: null};
  let summaryError = null;
  const sourcesSucceeded = ['changed', 'no_change'].includes(official.status)
    && ['changed', 'no_change'].includes(search.status) && search.receipts?.length
    && [official, search].every(result => result.receipts.length === result.evidence.length
      && result.receipts.every((receipt, index) => validEvidenceAt(result.evidence[index], receipt,
        session.date, Date.parse(summaryStartedAt))));
  if (sourcesSucceeded) {
    try {
      summaryResult = await maybeSummarize({
        sourceRunIds: [official.run.id, search.run.id], store, slotHour, meaningfulChangeCount, evidence: summaryEvidence,
        asOf: iso(clock()), key: summaryKey, fetcher: summaryFetcher, clock, policy: summaryPolicy,
      });
    } catch (error) {
      summaryError = safeSummaryError(error);
      summaryResult = {status: 'failed', summary: null};
    }
  } else {
    summaryResult = {status: 'skipped_source_failure', summary: null};
  }
  const summaryCapturedAt = summaryResult.summary?.generated_at ?? null;
  const summaryRun = {
    id: randomUUID(), source: 'luna_summary', ticker: '010060',
    report_date: session?.date ?? kstDate(summaryStartedAt),
    scheduled_slot_kst: slotHour, phase: official.run?.phase || search.run?.phase || 'unknown',
    started_at: summaryStartedAt,
    started_at_kst: new Date(Date.parse(summaryStartedAt) + 9 * 3_600_000).toISOString().replace(/Z$/, '+09:00'),
    captured_at: summaryCapturedAt,
    captured_at_kst: summaryCapturedAt
      ? new Date(Date.parse(summaryCapturedAt) + 9 * 3_600_000).toISOString().replace(/Z$/, '+09:00') : null,
    source_run_ids: [official.run?.id, search.run?.id], summary_id: summaryResult.summary?.id,
    status: summaryError ? 'failed' : summaryResult.status,
    error_code: summaryError, version_count: summaryResult.summary ? 1 : 0,
    meaningful_change_count: meaningfulChangeCount, retry_count: 0,
    external_retry_performed: false,
  };
  await recordRun(store, summaryRun);
  return {
    session_date: session?.date ?? null, slot_hour_kst: slotHour,
    official, search, preopen, summary: summaryResult,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const [calendarPath, rawHour] = process.argv.slice(2);
    if (!calendarPath || !/^\d{1,2}$/.test(rawHour ?? '')) {
      throw new Error('usage: node tools/collect_market_intelligence_slot.mjs <sessions.json> <8-17>');
    }
    const slotHour = Number(rawHour);
    if (slotHour < 8 || slotHour > 17) throw new Error('slot_out_of_range');
    const sessions = JSON.parse(await readFile(calendarPath, 'utf8'));
    if (!Array.isArray(sessions) || sessions.length > 1) throw new Error('expected_one_krx_session');
    const session = sessions[0] ?? null;
    const date = session?.date ?? kstDate(new Date());
    const result = await collectMarketIntelligenceSlot({
      store: marketIntelligenceStore(), session, slotHour,
      dartBeginDate: shiftDate(date, -7), dartEndDate: date,
      searchType: process.env.MI_SEARCH_TYPE ?? 'web',
    });
    console.log(JSON.stringify({
      session_date: result.session_date, slot_hour_kst: result.slot_hour_kst,
      official_status: result.official.status, search_status: result.search.status,
      preopen_status: result.preopen?.status ?? null, summary_status: result.summary.status,
    }));
    if (['failed', 'partial'].includes(result.official.status) || result.search.status === 'failed') {
      process.exitCode = 1;
    }
  } catch (error) {
    const message = error?.message ?? '';
    console.error(message.startsWith('usage:') || ['slot_out_of_range', 'expected_one_krx_session'].includes(message)
      ? message : error?.name || 'Collection failed.');
    process.exitCode = 1;
  }
}
