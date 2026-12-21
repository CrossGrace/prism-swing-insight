import {createHash} from 'node:crypto';
import {adjustedLadder, orderPlanPolicy, runOrderPlanReplay} from '../../dashboard/swing/policy-lab/runtime/order-plans.mjs';
import {mockExecution} from '../../dashboard/swing/policy-lab/runtime/kis-mock.mjs';
import {orderPlanVersion, readOrderPlans} from '../../tools/agent_order_plans.mjs';
import {DECISIONS, readAgentDecisions} from '../../tools/agent_daily_decisions.mjs';
import {AGENT_MODES, agentReplay} from '../../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {REPLAY_OPTIONS} from '../../dashboard/swing/policy-lab/runtime/contracts.mjs';
import {replayWithSupervision} from '../../dashboard/swing/policy-lab/runtime/editor-replay.mjs';
import {LADDER_FIELDS} from '../../dashboard/swing/policy-lab/capital-ladder.mjs';
import {FIELDS, MAX_DATASET_BYTES, TICKERS, prepareReplay, replay, validatePolicy} from '../../dashboard/swing/policy-lab/replay.mjs';
import {MAX_MACRO_BYTES} from '../../dashboard/swing/policy-lab/runtime/macro-overlay.mjs';
import {importSimulationRuns} from '../../tools/import_simulation_runs.mjs';
import {hasCaptureProvenance} from '../../tools/market_intelligence_tables.mjs';
import {marketIntelligenceEvidence, withVerifiedMarketRead} from '../../tools/market_intelligence_context.mjs';
import {createPrismLocalStore, requestDatasets as localRequestDatasets, requestTable as localRequestTable} from '../../tools/prism_local_store.mjs';

const requestTable = (_url, _key, tableName, query, options, storeOptions) =>
  localRequestTable(tableName, query, options, storeOptions);
const requestDatasets = (_url, _key, query, options, storeOptions) =>
  localRequestDatasets(query, options, storeOptions);

const table = 'prism_simulation_runs';
const headers = {'Cache-Control': 'private, no-store'};
const json = (value, status = 200) => Response.json(value, {status, headers});
const problem = (message, status) => json({message}, status);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const day = value => /^\d{4}-\d{2}-\d{2}$/.test(value ?? '')
  && new Date(value + 'T00:00:00Z').toJSON()?.slice(0, 10) === value;
const instant = /^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|\+00:00)$/;
const listSize = 15;
const summaryFields = 'id,created_at,summary,favorite_at';
const PAPER_EXECUTION_MODE = 'mock';
const PAPER_INITIAL_CAPITAL = 10_000_000;

const canonicalJson = value => {
  if (Array.isArray(value)) return '[' + value.map(canonicalJson).join(',') + ']';
  if (value && typeof value === 'object') return '{' + Object.keys(value).sort()
    .map(key => JSON.stringify(key) + ':' + canonicalJson(value[key])).join(',') + '}';
  return JSON.stringify(value);
};
const payloadHash = input => createHash('sha256').update(canonicalJson(input)).digest('hex');
const safeCreatedAt = value => typeof value === 'string' && instant.test(value) && Number.isFinite(Date.parse(value))
  ? value : null;

function parseRunCursor(value) {
  const [key, id, ...extra] = value.split('|');
  if (extra.length || !uuid.test(id ?? '')) return null;
  if (key === 'legacy') return {legacy: true, id};
  if (!instant.test(key) || !Number.isFinite(Date.parse(key))) return null;
  return {legacy: false, id, time: Date.parse(key)};
}

function compareRunRows(left, right) {
  const leftTime = left.created_at === null ? null : Date.parse(left.created_at);
  const rightTime = right.created_at === null ? null : Date.parse(right.created_at);
  if (leftTime === null && rightTime !== null) return 1;
  if (leftTime !== null && rightTime === null) return -1;
  if (leftTime !== rightTime) return rightTime - leftTime;
  return String(right.id).localeCompare(String(left.id));
}

function followsRunCursor(row, cursor) {
  if (!cursor) return true;
  if (cursor.legacy) return row.created_at === null && String(row.id).localeCompare(cursor.id) < 0;
  if (row.created_at === null) return true;
  const time = Date.parse(row.created_at);
  return time < cursor.time || (time === cursor.time && String(row.id).localeCompare(cursor.id) < 0);
}

async function savedRunResponse(run) {
  // Preserve the execution ledger. Never substitute newer data in a saved result.
  const {summary, result} = run;
  const saved = result?.macroEvidence;
  if (saved || result?.agentComparison || result?.orderPlanComparison) {
    await withVerifiedMarketRead(createPrismLocalStore(), async read => {
      if (result.agentComparison || result.orderPlanComparison) filterSavedDecisions(read, summary, result);
      await filterSavedMacro(read, summary, result, saved);
    });
  }
  return {id: run.id, owner_id: run.owner_id, created_at: safeCreatedAt(run.created_at), summary, result};
}

export function filterSavedDecisions(read, summary, result) {
  const current = new Set(read(DECISIONS, {ticker: 'eq.' + summary.ticker,
    and: '(target_date.gte.' + summary.start + ',target_date.lte.' + summary.end + ')'}).map(canonicalJson));
  for (const comparison of [result.agentComparison, result.orderPlanComparison]) {
    if (!Array.isArray(comparison?.records)) continue;
    const missing = new Set(comparison.missing);
    comparison.records = comparison.records.filter(record => {
      const {adjustment, ...row} = record;
      let valid = current.has(canonicalJson(row));
      if (valid && comparison === result.orderPlanComparison && adjustment !== undefined) {
        try { valid = canonicalJson(adjustment) === canonicalJson(adjustedLadder(result.policy, row.opinion)); }
        catch { valid = false; }
      }
      if (!valid) missing.add(row.target_date);
      return valid;
    });
    comparison.covered = comparison.records.length;
    comparison.missing = [...missing].sort();
  }
}

async function filterSavedMacro(read, summary, result, saved) {
  if (saved && [saved.rows, saved.reports].some(list => list?.some(hasCaptureProvenance))) {
    const current = summary?.start && summary.end
      ? await marketIntelligenceEvidence(read, summary) : {rows: [], reports: []};
    let removed = false;
    for (const field of ['rows', 'reports']) {
      const valid = new Set(current[field].map(canonicalJson));
      const records = saved[field] ?? [];
      saved[field] = records.filter(row => !hasCaptureProvenance(row) || valid.has(canonicalJson(row)));
      if (saved[field].length !== records.length) removed = true;
    }
    if (removed && result.provider) delete result.provider.macroCoverage;
  }
}

function executeMockOrderPlan(input, replay) {
  if (input.executionMode !== PAPER_EXECUTION_MODE || input.initialCapital !== PAPER_INITIAL_CAPITAL
      || !AGENT_MODES.includes(input.orderPlanMode) || input.strictOrderPlans !== true) {
    throw new Error('모의 주문은 엄격한 장전 계획·1분봉 재생·초기자금 1,000만원으로만 실행할 수 있습니다.');
  }
  const result = replay();
  return {...result, execution: {
    mode: PAPER_EXECUTION_MODE, initialCapital: PAPER_INITIAL_CAPITAL,
    brokerOrdersSent: 0, fillSource: 'stored-one-minute-bars',
  }};
}

const chartSeries = sessions => sessions.map(({date, bars}) => [date,
  bars.map(({time, open, high, low, close, volume, vwap, ema20}) =>
    [time, open, high, low, close, volume, vwap, ema20])]);

async function loadRecordedChart(run, url, key) {
  if (!run.result.historySource || !run.result.datasetId || run.result.series?.length) return;
  const response = await requestDatasets(url, key, {
    ticker: 'eq.' + run.summary.ticker, id: 'eq.' + run.result.datasetId, select: 'dataset', limit: 1,
  });
  const [entry] = await response.json();
  if (!entry) return;
  const data = prepareReplay(entry.dataset);
  run.result.series = chartSeries([...data.search, ...data.validation].filter(session =>
    session.date >= run.summary.start && session.date <= run.summary.end));
}

async function marketHistory(url, key, {ticker, start, end}) {
  const lookback = new Date(Date.parse(start) - 4 * 86_400_000).toISOString();
  const response = await requestTable(url, key, 'prism_v3_market_history', {
    select: 'payload', or: '(ticker.is.null,ticker.eq.' + ticker + ')',
    and: '(available_at.gte.' + lookback + ',available_at.lt.' + end + 'T16:31:00+09:00)',
    series: 'in.(KOSPI_DAILY,KOSDAQ_DAILY,SECTOR_DAILY,CHIPS_DAILY,RATE_DECISION,NASDAQ,SOLAR_DAILY)',
    order: 'available_at.desc,id.desc', limit: 1000,
  });
  return {market: (await response.json()).map(row => row.payload)
    .filter(row => row.availabilityBasis !== 'estimated_public_close')};
}

async function macroHistory(url, key, input) {
  return marketIntelligenceEvidence(createPrismLocalStore(), input);
}

export function createRun(source, input, macroEvidence, agentRecords = [], orderPlans = []) {
  const fields = ['id', 'name', 'entryMode', 'strategies', ...REPLAY_OPTIONS, ...LADDER_FIELDS, ...FIELDS.map(([field]) => field)];
  const validator = input.orderPlanMode ? orderPlanPolicy : validatePolicy;
  const policy = validator(Object.fromEntries(fields
    .filter(field => Object.hasOwn(input.policy ?? {}, field))
    .map(field => [field, input.policy[field]])));
  if (typeof policy.id !== 'string' || !policy.id || policy.id.length > 64) {
    throw new Error('정책을 다시 선택하세요.');
  }
  const data = prepareReplay(source);
  const available = input.scope === 'search' ? data.search : input.scope === 'validation'
    ? data.validation : [...data.search, ...data.validation];
  const startIndex = available.findIndex(session => session.date === input.start);
  const endIndex = available.findIndex(session => session.date === input.end);
  if (startIndex < 0 || endIndex < startIndex) throw new Error('선택한 기간에 해당하는 거래일을 확인하세요.');
  const sessions = available.slice(startIndex, endIndex + 1);
  if (input.orderPlanModesByDate) {
    const dates = Object.keys(input.orderPlanModesByDate);
    if (dates.length !== sessions.length || sessions.some(({date}) => !Object.hasOwn(input.orderPlanModesByDate, date))) {
      throw new Error('선택 기간의 모든 거래일에 장전 계획 구분을 지정하세요.');
    }
  }
  if (input.orderPlanMode) {
    const replay = () => runOrderPlanReplay(source.ticker, sessions, policy, input.initialCapital, input.orderPlanMode,
      orderPlanVersion(policy), orderPlans, {strict: input.strictOrderPlans === true, modesByDate: input.orderPlanModesByDate});
    const {ledger, comparison, execution} = input.executionMode === PAPER_EXECUTION_MODE
      ? executeMockOrderPlan(input, replay) : replay();
    const {trades, events, orders, ...metrics} = ledger;
    return {
      summary: {ticker: source.ticker, name: policy.name + ' · Agentic L4', start: input.start, end: input.end,
        scope: input.scope, count: trades.length, net: metrics.liquidatedNet},
      result: {version: 2, policy, datasetId: input.datasetId, metrics, trades, events, orders,
        series: chartSeries(sessions), orderPlanComparison: comparison, ...(execution ? {execution} : {})},
    };
  }
  const {macroDecisions, evidence} = input;
  if (evidence !== undefined && (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)
      || Buffer.byteLength(JSON.stringify(evidence)) > 1_000_000 || macroDecisions !== undefined)) {
    throw new Error('시황·Agentic 재생 기록은 최대 1 MB의 JSON 객체를 사용하세요.');
  }
  if (macroDecisions !== undefined && (source.ticker !== '010060'
      || Buffer.byteLength(JSON.stringify(macroDecisions)) > MAX_MACRO_BYTES)) {
    throw new Error('OCI홀딩스 매크로 의견은 최대 64 KB까지 사용할 수 있습니다.');
  }
  const {lunaEnabled, marketEnabled, adaptivePricing, entryMode, restingDepth} = policy;
  if (macroDecisions !== undefined && (lunaEnabled !== undefined || marketEnabled !== undefined)) {
    if (!lunaEnabled || !marketEnabled || !Array.isArray(macroDecisions)
        || sessions.some(({date}) => !macroDecisions.some(row => row?.target_session === date))) {
      throw new Error('OCI 매크로 의견을 사용하려면 두 판단 옵션을 켜고 각 거래일의 판단 기록을 불러오세요.');
    }
  }
  if (policy.agentMode && macroDecisions !== undefined) throw new Error('A1 재생과 별도 매크로 의견은 동시에 사용할 수 없습니다.');
  const agent = policy.agentMode ? agentReplay(source.ticker, sessions, policy.agentMode, agentRecords) : null;
  const supervised = macroDecisions === undefined && (lunaEnabled || marketEnabled || adaptivePricing);
  const execute = agent => supervised || agent
    ? replayWithSupervision(source.ticker, [...data.search, ...data.validation], sessions, policy, input.initialCapital,
      evidence, macroEvidence, agent)
    : {ledger: replay(sessions, policy, input.initialCapital, undefined, {macroDecisions,
      ...(restingDepth !== undefined && entryMode === 'restingLadder' ? {ladderResearch: {restingDepth}} : {})})};
  const {ledger, provider} = execute(agent);
  let agentComparison;
  if (agent) {
    const baseline = execute(null).ledger;
    const outcomes = ({liquidatedNet: net, drawdown, win, averageWin, averageLoss, payoffRatio, trades}) =>
      ({net, drawdown, win, averageWin, averageLoss, payoffRatio, count: trades.length});
    const blocked = [...(ledger.supervisorAudit ?? []), ...(ledger.orders ?? []).flatMap(order =>
      (order.pauseDecisionIds ?? []).map(decisionId => ({date: order.date, decisionId})))];
    agentComparison = {version: agent.version, mode: agent.mode, off: outcomes(baseline), on: outcomes(ledger),
      difference: ledger.liquidatedNet - baseline.liquidatedNet, expected: sessions.length,
      covered: agent.records.length, missing: agent.missing,
      blockedDays: [...new Set(blocked.filter(row => row.decisionId?.startsWith(agent.version + ':')).map(row => row.date))],
      records: agent.records};
  }
  const {trades, events, orders, ...metrics} = ledger;
  return {
    summary: {ticker: source.ticker, name: policy.name, start: input.start, end: input.end,
      scope: input.scope, count: trades.length, net: metrics.liquidatedNet},
    result: {version: 2, policy, datasetId: input.datasetId ?? null, metrics, trades, events,
      series: chartSeries(sessions), ...(provider ? {provider} : {}), ...(agentComparison ? {agentComparison} : {}), ...(evidence ? {evidence} : {}), ...(macroEvidence ? {macroEvidence} : {}), ...(orders ? {orders, macroDecisions: macroDecisions ?? []} : {})},
  };
}

export default async function handler(request, context) {
  const live = /^\/api\/live-runs(?:\.json)?$/.test(new URL(request.url).pathname);
  if (live && (request.method !== 'POST' || new URL(request.url).search))
    return problem('실전 경로는 mock 실행 요청만 지원합니다.', 405);
  if (!['GET', 'POST', 'PATCH', 'DELETE'].includes(request.method)) {
    return Response.json({message: 'GET, POST, PATCH, DELETE 요청을 지원합니다.'}, {status: 405, headers: {...headers, Allow: 'GET, POST, PATCH, DELETE'}});
  }
  const user = context?.user?.id;
  if (!user) return problem('로컬 사용자 정보가 없습니다.', 401);
  const url = '';
  const key = '';
  const query = new URL(request.url).searchParams;
  const owner = 'eq.' + user;

  try {
    if (request.method === 'DELETE') {
      const id = query.get('id');
      if (!uuid.test(id ?? '')) return problem('실행 기록 번호를 확인하세요.', 400);
      const response = await requestTable(url, key, table, {
        owner_id: owner, id: 'eq.' + id, select: 'id',
      }, {method: 'DELETE', prefer: 'return=representation'});
      const [deleted] = await response.json();
      return deleted ? json({id: deleted.id, deleted: true}) : problem('시뮬레이션 기록을 찾을 수 없습니다.', 404);
    }

    if (request.method === 'PATCH') {
      const id = query.get('id');
      if (!uuid.test(id ?? '')) return problem('실행 기록 번호를 확인하세요.', 400);
      const raw = await request.text();
      if (Buffer.byteLength(raw) > 512) return problem('기록 수정 요청 형식을 확인하세요.', 400);
      let input;
      try {
        input = JSON.parse(raw);
      } catch {
        return problem('기록 수정 요청 형식을 확인하세요.', 400);
      }
      if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return problem('기록 수정 요청 형식을 확인하세요.', 400);
      }
      const keys = Object.keys(input);
      const hasFavorite = Object.hasOwn(input, 'favorite');
      const hasName = Object.hasOwn(input, 'name');
      if (!keys.length || keys.some(field => !['favorite', 'name'].includes(field))
          || (!hasFavorite && !hasName)
          || (hasFavorite && typeof input.favorite !== 'boolean')
          || (hasName && (typeof input.name !== 'string' || !input.name.trim() || [...input.name.trim()].length > 80))) {
        return problem('즐겨찾기 또는 이름을 확인하세요. 이름은 1~80자까지 사용할 수 있습니다.', 400);
      }

      const changes = {};
      if (hasFavorite) changes.favorite_at = input.favorite ? new Date().toISOString() : null;
      if (hasName) {
        const current = await requestTable(url, key, table, {
          owner_id: owner, id: 'eq.' + id, select: 'summary', limit: 1,
        });
        const [saved] = await current.json();
        if (!saved) return problem('시뮬레이션 기록을 찾을 수 없습니다.', 404);
        if (!saved.summary || typeof saved.summary !== 'object' || Array.isArray(saved.summary)) {
          return problem('실행 기록의 이름을 수정할 수 없습니다.', 409);
        }
        changes.summary = {...saved.summary, name: input.name.trim()};
      }
      const response = await requestTable(url, key, table, {
        owner_id: owner, id: 'eq.' + id, select: summaryFields,
      }, {
        method: 'PATCH', body: JSON.stringify(changes), prefer: 'return=representation',
      });
      const [run] = await response.json();
      return run ? json(run) : problem('시뮬레이션 기록을 찾을 수 없습니다.', 404);
    }
    if (request.method === 'GET') {
      if (query.get('market') === '1') {
        const ticker = query.get('ticker');
        const start = query.get('start');
        const end = query.get('end');
        if (!TICKERS.has(ticker) || !day(start) || !day(end)
            || start > end || Date.parse(end) - Date.parse(start) > 370 * 86_400_000) {
          return problem('종목과 시황 조회 구간을 확인하세요.', 400);
        }
        try {
          return json(await marketHistory(url, key, {ticker, start, end}));
        } catch {
          return problem('로컬 시황을 불러오지 못했습니다.', 502);
        }
      }
      const id = query.get('id');
      if (id !== null) {
        if (!uuid.test(id)) return problem('실행 기록 번호를 확인하세요.', 400);
        const response = await requestTable(url, key, table,
          {owner_id: owner, id: 'eq.' + id, select: 'id,created_at,summary,result'});
        const [run] = await response.json();
        if (!run) return problem('시뮬레이션 기록을 찾을 수 없습니다.', 404);
        try {
          await loadRecordedChart(run, url, key);
        } catch {
          // An unavailable price snapshot must not hide the saved execution ledger.
        }
        return json(await savedRunResponse(run));
      }
      const cursorText = query.get('before');
      const cursor = cursorText === null ? null : parseRunCursor(cursorText);
      if (cursorText !== null && !cursor) return problem('기록 조회 기준을 확인하세요.', 400);
      const response = await requestTable(url, key, table, {
        owner_id: owner, select: summaryFields,
        ...(query.get('favorites') === '1' ? {favorite_at: 'not.is.null'} : {}),
      });
      const rows = (await response.json()).map(run => ({...run, created_at: safeCreatedAt(run.created_at)})
        ).sort(compareRunRows);
      const page = rows.filter(run => followsRunCursor(run, cursor));
      const items = page.slice(0, listSize);
      const last = items.at(-1);
      const next = page.length > listSize
        ? (last.created_at === null ? 'legacy|' + last.id : last.created_at + '|' + last.id) : null;
      return json({items, next});
    }

    const raw = await request.text();
    if (Buffer.byteLength(raw) > MAX_DATASET_BYTES + 1_000_000 + 8192) return problem('최대 4 MB의 분봉 데이터를 사용할 수 있습니다.', 413);
    let input;
    try {
      input = JSON.parse(raw);
    } catch {
      return problem('시뮬레이션 요청 형식을 확인하세요.', 400);
    }
    if (live && input?.executionMode !== PAPER_EXECUTION_MODE)
      return problem('실전 경로는 mock 모드만 지원합니다.', 400);
    if (query.get('import') === '1') {
      let runs;
      try {
        runs = importSimulationRuns(input, user);
      } catch (error) {
        return problem(error instanceof SyntaxError ? 'JSON 파일의 형식을 확인하세요.' : error.message, 400);
      }
      const body = JSON.stringify(runs);
      if (Buffer.byteLength(body) > MAX_DATASET_BYTES) return problem('저장할 결과가 너무 큽니다.', 413);
      const response = await requestTable(url, key, table, {on_conflict: 'id', select: 'id'}, {
        method: 'POST', body, prefer: 'resolution=ignore-duplicates,return=representation',
      });
      const inserted = (await response.json()).length;
      return json({id: runs[0].id, count: runs.length, inserted}, inserted ? 201 : 200);
    }

    if (!uuid.test(input?.id ?? '') || !TICKERS.has(input.ticker)
        || !['all', 'search', 'validation'].includes(input.scope)
        || (input.strictOrderPlans !== undefined && (typeof input.strictOrderPlans !== 'boolean' || !input.orderPlanMode))
        || (input.executionMode !== undefined && input.executionMode !== PAPER_EXECUTION_MODE)
        || (input.persistResult !== undefined && typeof input.persistResult !== 'boolean')
        || (input.orderPlanModesByDate !== undefined && (input.executionMode !== PAPER_EXECUTION_MODE
          || input.orderPlanMode !== 'retrospective' || input.strictOrderPlans !== true
          || !input.orderPlanModesByDate || typeof input.orderPlanModesByDate !== 'object'
          || Array.isArray(input.orderPlanModesByDate) || Object.entries(input.orderPlanModesByDate).length > 150
          || Object.entries(input.orderPlanModesByDate).some(([date, mode]) => !day(date)
            || date < input.start || date > input.end || !AGENT_MODES.includes(mode))))
        || (input.executionMode === PAPER_EXECUTION_MODE && (input.strictOrderPlans !== true
          || input.initialCapital !== PAPER_INITIAL_CAPITAL || !AGENT_MODES.includes(input.orderPlanMode)))
        || (input.orderPlanMode != null && (!AGENT_MODES.includes(input.orderPlanMode) || !input.datasetId))
        || !day(input.start) || !day(input.end) || input.start > input.end
        || (input.datasetId != null && !/^[0-9a-f]{64}$/.test(input.datasetId))
        || !Number.isSafeInteger(input.initialCapital) || input.initialCapital <= 0) {
      return problem('종목, 정책, 시뮬레이션 기간을 확인하세요.', 400);
    }

    const requestPayloadSha256 = payloadHash(input);
    if (input.persistResult !== false) {
      const existingResponse = await requestTable(url, key, table, {
        id: 'eq.' + input.id, owner_id: owner, select: 'id,created_at,owner_id,summary,result,request_payload_sha256', limit: 1,
      });
      const [existingRun] = await existingResponse.json();
      if (existingRun) {
        if (existingRun.request_payload_sha256 !== requestPayloadSha256) {
          return problem('같은 실행 번호에 다른 요청이 이미 저장되어 있습니다.', 409);
        }
        return json(await savedRunResponse(existingRun));
      }
    }

    let source = input.dataset;
    if (input.datasetId) {
      const response = await requestDatasets(url, key, {
        ticker: 'eq.' + input.ticker, id: 'eq.' + input.datasetId, select: 'dataset', limit: 1,
      });
      const [entry] = await response.json();
      source = entry?.dataset;
    }
    if (source?.ticker !== input.ticker) return problem('선택한 종목의 분봉 데이터를 찾을 수 없습니다.', 400);
    let run;
    let macroEvidence;
    if (!input.orderPlanMode && input.evidence === undefined && input.macroDecisions === undefined
        && (input.policy?.lunaEnabled === true || input.policy?.marketEnabled === true)
        && uuid.test(input.policy?.sourceRunId ?? '')) {
      const response = await requestTable(url, key, table,
        {owner_id: owner, id: 'eq.' + input.policy.sourceRunId, select: 'summary,result', limit: 1});
      const [parent] = await response.json();
      if (parent?.summary?.ticker === input.ticker) {
        input.evidence = parent.result?.evidence;
        // Always rebuild local macro evidence from the current verified ledger.
        if (input.evidence === undefined && input.policy.lunaEnabled && input.policy.marketEnabled
            && parent.result?.macroDecisions?.length) {
          input.macroDecisions = parent.result.macroDecisions;
        }
      }
    }
    if (!input.orderPlanMode && input.evidence === undefined && input.macroDecisions === undefined
        && input.policy?.marketEnabled === true && input.policy?.lunaEnabled !== true) {
      try {
        input.evidence = await marketHistory(url, key, input);
      } catch {
        return problem('로컬 시황을 불러오지 못했습니다. 시황 기록 파일을 사용할 수 있습니다.', 502);
      }
    }
    try {
      if (!input.orderPlanMode && input.policy?.marketEnabled === true && input.macroDecisions === undefined) {
        macroEvidence = await macroHistory(url, key, input);
      }
      const store = createPrismLocalStore();
      const agentRecords = !input.orderPlanMode && AGENT_MODES.includes(input.policy?.agentMode)
        ? await readAgentDecisions(store, input.ticker,
          {start: input.start, end: input.end, mode: input.policy.agentMode}) : [];
      const orderPlanModes = input.orderPlanModesByDate ? [...new Set(Object.values(input.orderPlanModesByDate))]
        : input.orderPlanMode ? [input.orderPlanMode] : [];
      const orderPlans = input.orderPlanMode ? (await Promise.all(orderPlanModes.map(mode => readOrderPlans(store,
        input.ticker, orderPlanVersion(input.policy), {start: input.start, end: input.end, mode})))).flat() : [];
      run = createRun(source, input, macroEvidence, agentRecords, orderPlans);
    } catch (error) {
      return problem(error.message, 400);
    }
    if (input.executionMode === PAPER_EXECUTION_MODE) {
      try { Object.assign(run.result.execution, mockExecution(run.result, input.id, input.ticker)); }
      catch (error) { return problem(error.message, 400); }
      run.result.execution.persisted = input.persistResult !== false;
      run.result.execution.brokerOrdersSent = 0;
    }
    if (input.persistResult === false) {
      return json({id: input.id, created_at: new Date().toISOString(), ...run});
    }

    const response = await requestTable(url, key, table, {on_conflict: 'id', select: 'id,created_at,summary'}, {
      method: 'POST', body: JSON.stringify({id: input.id, owner_id: user,
        request_payload_sha256: requestPayloadSha256, ...run}),
      prefer: 'resolution=ignore-duplicates,return=representation',
    });
    const [saved] = await response.json();
    if (saved) {
      const readbackResponse = await requestTable(url, key, table, {
        id: 'eq.' + input.id, owner_id: owner,
        select: 'id,created_at,owner_id,summary,result,request_payload_sha256', limit: 1,
      });
      const [readback] = await readbackResponse.json();
      const persistedFields = value => value && canonicalJson({
        id: value.id, created_at: value.created_at, owner_id: value.owner_id,
        summary: value.summary, result: value.result, request_payload_sha256: value.request_payload_sha256,
      });
      if (!readback || persistedFields(readback) !== persistedFields(saved)
          || safeCreatedAt(readback.created_at) !== readback.created_at) {
        return problem('저장한 시뮬레이션 결과를 재조회하지 못했습니다.', 502);
      }
      return json(await savedRunResponse(readback), 201);
    }

    const existingResponse = await requestTable(url, key, table, {
      id: 'eq.' + input.id, owner_id: owner,
      select: 'id,created_at,owner_id,summary,result,request_payload_sha256', limit: 1,
    });
    const [sameRun] = await existingResponse.json();
    if (sameRun?.request_payload_sha256 === requestPayloadSha256) return json(await savedRunResponse(sameRun));
    return problem('같은 실행 번호에 다른 요청이 이미 저장되어 있습니다.', 409);
  } catch {
    return problem('로컬 시뮬레이션 기록을 처리하지 못했습니다.', 502);
  }
}
