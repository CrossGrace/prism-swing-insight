import {isAllowedRequestOrigin} from '../local-origin.mjs';
import {COMPANIES} from '../../dashboard/swing/policy-lab/market-intelligence-config.mjs';
import {marketIntelligenceContext} from '../../tools/market_intelligence_context.mjs';
import {kstDate} from '../../dashboard/swing/policy-lab/runtime/macro-context.mjs';
import {timestamp} from '../../dashboard/swing/policy-lab/runtime/v3-market.mjs';
import {ARCHIVE, MACRO, REPORTS, WATCHLIST} from '../../tools/local_market_intelligence_store.mjs';
import {DAILY_MACRO, DAILY_REPORTS} from '../../tools/market_intelligence_tables.mjs';
import {verifiedMarketStore} from '../../tools/local_market_intelligence_intake.mjs';
import {createPrismLocalStore, localRecordTransaction} from '../../tools/prism_local_store.mjs';

const headers = {'Cache-Control': 'private, no-store'};
const respond = (body, status = 200) => Response.json(body, {status, headers});
const fail = (message, status) => respond({message}, status);

function validDate(date) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) return false;
  const timestamp = Date.parse(date);
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString().slice(0, 10) === date;
}

export default async function handler(request) {
  if (!['GET', 'PATCH'].includes(request.method)) {
    return Response.json({message: '허용되지 않는 요청입니다.'}, {status: 405, headers: {...headers, Allow: 'GET, PATCH'}});
  }
  const url = new URL(request.url);
  const ticker = url.searchParams.get('ticker');
  const date = url.searchParams.get('date');
  const asOf = url.searchParams.get('asOf');
  const mode = url.searchParams.get('mode');
  if (!Object.hasOwn(COMPANIES, ticker)) return fail('종목코드를 확인해 주세요.', 400);
  if (date !== null && !validDate(date)) return fail('조회 날짜를 확인해 주세요.', 400);
  if (asOf !== null && (request.method !== 'GET' || date || !Number.isFinite(timestamp(asOf))
      || timestamp(asOf) > Date.now())) return fail('시황 기준 시각을 확인해 주세요.', 400);
  if (mode !== null && (mode !== 'research' || !asOf)) return fail('시황 조회 모드를 확인해 주세요.', 400);
  const filter = {ticker: 'eq.' + ticker};
  try {
    if (request.method === 'PATCH') {
      const store = createPrismLocalStore();
      if (!isAllowedRequestOrigin(request.headers.get('origin'), url.origin, process.env.PRISM_LOCAL_PUBLIC_ORIGIN)
          || request.headers.get('content-type')?.split(';')[0] !== 'application/json') {
        return fail('요청 출처를 확인해 주세요.', 403);
      }
      const value = await request.text();
      if (value.length > 128) return fail('수집 설정을 확인해 주세요.', 400);
      const body = JSON.parse(value);
      if (typeof body?.enabled !== 'boolean') return fail('수집 설정을 확인해 주세요.', 400);
      const [subscription] = await store(WATCHLIST, {...filter, select: 'enabled'}, {
        method: 'PATCH', body: JSON.stringify({enabled: body.enabled}), prefer: 'return=representation',
      });
      return subscription ? respond(subscription) : fail('지원 종목 설정을 찾지 못했습니다.', 404);
    }
    return await localRecordTransaction(undefined, async ({read}) => {
      const store = await verifiedMarketStore(read, asOf ? timestamp(asOf) : Date.now());
      return dashboardResponse(store, {asOf, ticker, mode, date, filter});
    }, {readOnly: true});
  } catch (error) {
    if (error instanceof SyntaxError && request.method === 'PATCH') return fail('수집 설정을 확인해 주세요.', 400);
    console.error('local market intelligence read failed', error);
    return fail('로컬 시황 데이터를 처리하지 못했습니다.', 502);
  }
}

async function dashboardResponse(store, {asOf, ticker, mode, date, filter}) {
  if (asOf) {
    const at = timestamp(asOf);
    const context = await marketIntelligenceContext(store, ticker, at);
    if (mode !== 'research') return respond(context);
    const [reconstructed] = await store(MACRO, {report_date: 'eq.' + kstDate(at),
      phase: 'eq.reconstructed', limit: 1});
    return respond({...context, reconstructed: reconstructed ?? null});
  }
  const selected = {...filter, ...(date ? {report_date: 'eq.' + date} : {})};
  const newest = {order: 'report_date.desc', limit: 1};
  const calendar = {...filter, order: 'report_date.desc', select: 'report_date', limit: 366};
  const readMacro = query => store(MACRO, query);
  const [reports, archives, [subscription], reportDays, archiveDays, liveMacro, reconstructed, macroDays] = await Promise.all([
    store(REPORTS, {...selected, ...newest, select: 'report_date,collected_at,phase,provider,sections'}),
    store(ARCHIVE, {...selected, ...newest, select: 'report_date,cutoff_at,reconstructed_at,observations'}),
    store(WATCHLIST, {...filter, select: 'enabled'}),
    store(REPORTS, calendar),
    store(ARCHIVE, calendar),
    readMacro({...(date ? {report_date: 'eq.' + date} : {}), phase: 'in.(preopen,late)',
      order: 'report_date.desc,captured_at.desc,stage.desc', limit: 1}),
    readMacro({...(date ? {report_date: 'eq.' + date} : {}), phase: 'eq.reconstructed',
      order: 'report_date.desc', limit: 1}),
    readMacro({select: 'report_date', order: 'report_date.desc', limit: 732}),
  ]);
  const dailyQuery = {available_at: 'lte.' + new Date().toISOString(), order: 'available_at.desc,stage.desc'};
  const dailyReports = store(DAILY_REPORTS, {...dailyQuery, ...filter, select: 'report_date'});
  const dailyMacros = store(DAILY_MACRO, {...dailyQuery, select: 'report_date'});
  reportDays.push(...dailyReports);
  macroDays.push(...dailyMacros);
  const selectedDay = date ?? [dailyReports, dailyMacros, reports, archives, liveMacro, reconstructed]
    .map(rows => rows[0]?.report_date).filter(Boolean).sort().at(-1);
  const recentDates = [...new Set([...reportDays, ...archiveDays, ...macroDays].map(row => row.report_date))].sort().reverse();
  const query = {...dailyQuery, report_date: 'eq.' + selectedDay, limit: 1};
  const [dailyReport] = store(DAILY_REPORTS, {...query, ...filter});
  const [dailyMacro] = store(DAILY_MACRO, query);
  const report = reports.find(row => row.report_date === selectedDay);
  if (dailyMacro && !dailyMacro.executive_summary) {
    const [previous] = store(DAILY_MACRO, {...query, executive_summary: 'not.is.null'});
    if (previous) {
      dailyMacro.executive_summary = previous.executive_summary;
      dailyMacro.summaryPhase = previous.phase;
    }
  }
  const macro = [...liveMacro, ...reconstructed].find(row => row.report_date === selectedDay) ?? null;
  if (macro && !macro.intakeId && macro.phase !== 'reconstructed' && !macro.executive_summary) {
    const [lastSummary] = await readMacro({report_date: 'eq.' + selectedDay, executive_summary: 'not.is.null',
      phase: 'in.(preopen,late)', select: 'phase,executive_summary', order: 'captured_at.desc', limit: 1});
    if (lastSummary) {
      macro.executive_summary = lastSummary.executive_summary;
      macro.summaryPhase = lastSummary.phase;
    }
  }
  const availability = new Map();
  const mark = (rows, key) => rows.forEach(({report_date}) => {
    if (!availability.has(report_date)) availability.set(report_date, {date: report_date, archive: false, report: false, macro: false});
    availability.get(report_date)[key] = true;
  });
  mark(archiveDays, 'archive');
  mark(reportDays, 'report');
  mark(macroDays, 'macro');
  const recentAvailability = [...availability.values()].sort((a, b) => b.date.localeCompare(a.date));
  return respond({
    macro: liveMacro[0]?.report_date === selectedDay ? macro : dailyMacro ?? macro, macroAvailable: true,
    ...(dailyMacro && {dailyMacro}), ...(dailyReport && {dailyReport}),
    report: report?.intakeId ? report : dailyReport ?? report ?? null,
    archive: archives.find(row => row.report_date === selectedDay) ?? null,
    enabled: subscription?.enabled ?? null,
    recentDates: recentDates.slice(0, 366),
    recentAvailability: recentAvailability.slice(0, 366),
  });
}
