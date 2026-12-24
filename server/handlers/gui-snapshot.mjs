import {watchSnapshot} from './watch-summary.mjs';
import {miSnapshot} from './mi-reader.mjs';
import {accountSnapshot} from './kis-account.mjs';
import {readDashboardSnapshot} from '../../tools/prism_local_store.mjs';
import {verifiedMarketStore} from '../../tools/local_market_intelligence_intake.mjs';
import * as marketTables from '../../tools/market_intelligence_tables.mjs';
import {timestamp} from '../../dashboard/swing/policy-lab/runtime/v3-market.mjs';
import {DECISIONS} from '../../tools/agent_daily_decisions.mjs';
import {agentDecisionId,modelLabel} from '../../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
import {SECTIONS} from '../../dashboard/swing/policy-lab/market-intelligence-config.mjs';
import {PLAN_VERSION, LEGACY_PLAN_VERSIONS} from '../../dashboard/swing/policy-lab/runtime/order-plans.mjs';
import {TICKERS} from '../../dashboard/swing/policy-lab/runtime/contracts.mjs';
import {filterSavedDecisions} from './simulation-runs.mjs';

const pick = (row, fields) => Object.fromEntries(fields.split(' ').map(key => {
  const value = row?.[key];
  return [key, typeof value === 'string' ? value.slice(0, 1200) : Number.isFinite(value) ? value : null];
}));
const list = value => Array.isArray(value) ? value : [];
const policy = row => ({...pick(row, 'name entryMode entryDip addStepPct spacing stop stopAnchor agentMode'),
  targets: list(row?.targets).filter(Number.isFinite), weights: list(row?.weights).filter(Number.isFinite)});
const decision = row => ({...pick(row, 'target_date mode version as_of completed_at'),
  ...(modelLabel(row) ? {modelLabel:modelLabel(row)} : {}),
  ...pick(row.opinion, 'action rationale'), adjustment: row.adjustment ? policy(row.adjustment) : null});

function marketFields(row, fields) {
  const projected = pick(row, fields);
  for (const [key, value] of Object.entries(projected)) {
    if (typeof value === 'string') projected[key] = value.replace(/https?:\/\/\S+/gi, '[링크 생략]');
  }
  return projected;
}

function sources(row) {
  return list(row.sources).slice(0, 6).map(source => {
    // Display attribution without sending a request or exposing URL parameters.
    const url = URL.parse(source?.url);
    const host = url?.protocol === 'https:' && !url.username && !url.password ? url.hostname : null;
    const attribution = {...marketFields(source, 'title source date'), host};
    for (const key of ['publishedAt', 'capturedAt', 'availableAt']) {
      if (Number.isFinite(timestamp(source?.[key]))) attribution[key] = source[key];
    }
    return attribution;
  });
}

function provenance(row, editorial) {
  if (editorial) return 'editorial';
  if (row.reconstructed || row.phase === 'reconstructed' || row.sourceClass === 'restored'
      || row.mode === 'retrospective') return 'restored';
  return row.intakeId && row.phase === 'preopen' && row.sourceClass === 'observed' ? 'observed' : 'unverified';
}

function reportView(row, editorial = false) {
  if (!row) return;
  return {...marketFields(row, 'report_date collected_at available_at phase stage provider'),
    sourceClass: provenance(row, editorial),
    sections: list(row.sections).slice(0, 16).map(section => ({
      ...marketFields(section, 'id summary availableAt'),
      title: Object.hasOwn(SECTIONS, section.id) ? SECTIONS[section.id] : marketFields(section, 'title').title,
      sources: sources(section),
    }))};
}

function macroView(row, editorial = false, summaryRow = row) {
  if (!row) return;
  const summary = summaryRow?.executive_summary;
  return {...marketFields(row, 'report_date captured_at available_at phase stage'),
    sourceClass: provenance(row, editorial),
    indicators: list(row.indicators).slice(0, 32).map(item =>
      marketFields(item, 'id label value unit status source observationDate observedAt capturedAt availableAt')),
    summary: summary ? {...marketFields(summaryRow, 'captured_at available_at phase'),
      ...marketFields(summary, 'generatedAt provider')} : null,
    items: list(summary?.items).slice(0, 16).map(item => ({
      ...marketFields(item, 'id text'), sources: sources(item),
      indicatorIds: list(item.indicatorIds).filter(id => typeof id === 'string' && /^[A-Z0-9_]{1,32}$/.test(id)).slice(0, 32),
    }))};
}

// Presentation only. The caller supplies the verified, cutoff-scoped store, never raw SQLite rows.
export function marketPresentation(store, ticker, cutoff, tables = marketTables) {
  const {MACRO, REPORTS, ARCHIVE, DAILY_MACRO, DAILY_REPORTS} = tables;
  const latest = {order: 'report_date.desc,intakeId.desc,captured_at.desc,stage.desc', limit: 1};
  const company = {ticker: 'eq.' + ticker};
  const visible = row => row && !row.synthetic && !['fixture','synthetic'].includes(row.sourceClass)
    && row.origin !== 'fixture' ? row : undefined;
  const report = visible(store(REPORTS, {...latest, ...company})[0]);
  const archive = visible(store(ARCHIVE, {...latest, ...company})[0]);
  const macro = visible(store(MACRO, {...latest, phase: 'in.(preopen,late,reconstructed)'})[0]);
  const daily = (table, query = {}) => {
    if (!table) return;
    const [row] = store(table, {phase: 'in.(preopen,late)', available_at: 'lte.' + new Date(cutoff).toISOString(),
      order: 'report_date.desc,available_at.desc,stage.desc', limit: 1, ...query});
    if (!visible(row) || row.reconstructed || row.intakeId) return;
    const captured = timestamp(table === DAILY_MACRO ? row.captured_at : row.collected_at);
    const available = timestamp(row.available_at);
    if (captured <= available && available <= cutoff) return row;
  };
  const dailyReport = daily(DAILY_REPORTS, company);
  const dailyMacro = daily(DAILY_MACRO);
  const date = [report, macro, dailyReport, dailyMacro].map(row => row?.report_date).filter(Boolean).sort().at(-1);
  const current = row => (dailyMacro || dailyReport) && row?.report_date !== date ? undefined : row;
  // A later numbers-only refresh must not change the timestamps of the earlier daily summary.
  const summary = current(dailyMacro) && !dailyMacro.executive_summary
    ? daily(DAILY_MACRO, {report_date: 'eq.' + date, executive_summary: 'not.is.null'}) : dailyMacro;
  return {
    report: reportView(current(report)), macro: macroView(current(macro)),
    dailyReport: reportView(current(dailyReport), true), dailyMacro: macroView(current(dailyMacro), true, summary),
    archive: archive && marketFields(archive, 'report_date cutoff_at reconstructed_at'),
  };
}

function replay(result, summary, store) {
  if (result?.version !== 2) throw Error('unsupported');
  const missingLedger = result.provider?.hasLedger === false;
  const plans = result.orderPlanComparison;
  const comparison = plans ?? result.agentComparison;
  const imported = Boolean(result.historySource || result.provider);
  const planReplay = result.policy?.entryMode === 'capitalLadder'
    && [PLAN_VERSION, ...LEGACY_PLAN_VERSIONS].includes(plans?.version);
  const resting = !imported && (result.policy?.entryMode === 'restingLadder' || planReplay);
  if (comparison) filterSavedDecisions(store, summary, result);
  const records = list(comparison?.records).filter(row => !row.synthetic && row.ticker === summary.ticker);
  const byId = Map.groupBy(records, record => plans
    ? [record.version, record.mode, record.target_date].join(':') : agentDecisionId(record));
  function links(row) {
    const references = [['판단', row.decisionId], ['가격', row.priceDecisionId],
      ...list(row.pauseDecisionIds).map(id => ['보류', id])];
    return references.filter(([, id]) => typeof id === 'string' && id).map(([role, id]) => {
      const matches = byId.get(id);
      return {role, decisionIndex: matches?.length === 1 ? records.indexOf(matches[0]) : null};
    });
  }
  function rows(source, fields, kind) {
    if (missingLedger || !Array.isArray(source)) return null;
    // Native replays retain real arrays. Older imports may have synthesized either empty list.
    if (!source.length && imported) {
      const provider = result.provider;
      if (provider?.hasLedger !== true) return null;
      const native = !result.historySource;
      if (kind === 'fill' && (provider.hasEvents ?? native) !== true) return null;
      if (kind === 'exit' && (provider.hasTrades ?? native) !== true) return null;
    }
    return source.map(row => {
      const item = {...pick(row, fields), kind, links: links(row)};
      // runOrderPlanReplay executes a resting ladder even for a capitalLadder policy.
      if (kind === 'order' && row.side == null && resting && Number.isInteger(row.activeMinute)
          && Number.isFinite(row.limit) && Number.isInteger(row.stage)) {
        item.side = 'buy';
        item.sideSource = 'restingLadder';
      }
      return item;
    });
  }
  return {
    completedCount: Number.isSafeInteger(summary.count) && summary.count > 0 ? summary.count : null,
    policy: policy(result.policy),
    capital: Number.isFinite(result.metrics?.initialCapital) ? result.metrics.initialCapital : null,
    daily: list(result.metrics?.dailyEquity).length<=1000 ?
      list(result.metrics?.dailyEquity).map(row=>pick(row,'date equity')) : [],
    orders: rows(result.orders, 'id date time activeMinute side stage limit weight status reason fillTime reductionPct', 'order'),
    fills: rows(result.events, 'id campaignId date time side price shares amount reason strategy sharesHeld realizedPnl fee tax', 'fill'),
    exits: rows(result.trades, 'id exitDate exit sell shares reason strategy net', 'exit'),
    audit: rows(result.metrics?.supervisorAudit, 'date time action', 'audit'),
    decisions: records.map(decision),
    coverage: pick(comparison, 'expected'),
  };
}

function prices(sessions, start, end) {
  let count = 0;
  return list(sessions).flatMap(([date, bars]) => {
    if (start && date < start || end && date > end) return [];
    if ((count += bars.length) > 100000) throw Error('series limit');
    return [[date, bars.map(([time, open, high, low, close]) => [time, open, high, low, close])]];
  });
}

function dataset(db, ticker, id) {
  const row = db.prepare(`SELECT value_json FROM prism_records
    WHERE table_name='prism_minute_datasets' AND record_key=(
    SELECT record_key FROM prism_records WHERE table_name='prism_minute_datasets'
    AND json_extract(value_json,'$.ticker')=? AND (? IS NULL OR record_key=?)
    ORDER BY json_extract(value_json,'$.dataset.sessions[#-1][0]') DESC,
      json_extract(value_json,'$.dataset.sessions[0][0]'), record_key LIMIT 1) AND length(CAST(value_json AS BLOB)) <= 5000000`)
    .get(ticker, id, JSON.stringify([id]));
  if (!row) return [];
  const entry = JSON.parse(row.value_json);
  if (entry.synthetic || entry.dataset?.synthetic || entry.dataset?.ticker !== ticker || entry.dataset.version !== 1 || id && entry.id !== id) return [];
  return entry.dataset.sessions;
}

export async function guiSnapshot(query, root) {
  const ticker = query.get('ticker'), view = query.get('view'), id = query.get('run');
  // The market page has no symbol. The board adds the shared summary and the indicators.
  if (view==='market-intelligence' && query.size===1) return process.env.PRISM_OCI_BOARD_ROOT
    ? {status:200,body:{view,watch:{decisionEligible:false}}} : {status:503,body:{state:'unavailable'}};
  // The local research dashboard does not depend on the legacy chart service.
  if (view==='market-intelligence' && query.size===2 && process.env.PRISM_OCI_BOARD_ROOT && process.env.PRISM_WATCH_ROOT) {
    const result=await watchSnapshot(process.env.PRISM_WATCH_ROOT,query);
    if (result.status===404 && TICKERS.has(ticker)) {
      return {status:200,body:{ticker,view,watch:{ticker,decisionEligible:false,history:[],company:null}}};
    }
    return result;
  }
  // A legacy selector entry alone does not mean that issuer has been enrolled.
  if (process.env.PRISM_WATCH_ROOT && ticker!=='010060' && (!TICKERS.has(ticker) || query.size===2)) {
    const result=await watchSnapshot(process.env.PRISM_WATCH_ROOT,query);
    if (result.status!==404 || !TICKERS.has(ticker)) return result;
  }
  if (view === 'market-intelligence') return miSnapshot(query);
  const review = ['live-policy', 'paper-policy'].includes(view);
  if (!TICKERS.has(ticker) || !review && !['live-status', 'agentic-decision'].includes(view)
      || id !== null && (!review || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))
      || query.size !== (id === null ? 2 : 3)) return {status: 400, body: {state: 'invalid'}};
  return readDashboardSnapshot(async (db, read) => {
    const ok = body => ({status: 200, body: {view, ticker, ...body}});
    if (view === 'live-status') return ok({account:accountSnapshot(db,ticker),series: prices(dataset(db, ticker, null))});
    if (!review) {
      const cutoff = Date.now();
      const store = await verifiedMarketStore(read, cutoff);
      return ok({decisions: store(DECISIONS, {ticker: 'eq.' + ticker, order: 'target_date.desc', limit: 30}).filter(row => !row.synthetic).map(decision)});
    }
    // Project summaries in SQLite. Never materialize the entire replay archive in JS.
    const runs = db.prepare(`SELECT json_extract(value_json,'$.id') id,
      json_extract(value_json,'$.summary.name') name, json_extract(value_json,'$.created_at') created,
      json_extract(value_json,'$.summary.start') start, json_extract(value_json,'$.summary.end') end,
      json_extract(value_json,'$.summary.net') net, json_extract(value_json,'$.summary.count') count
      FROM prism_records WHERE table_name='prism_simulation_runs'
      AND coalesce(json_extract(value_json,'$.synthetic'),0)=0 AND coalesce(json_extract(value_json,'$.result.synthetic'),0)=0
      AND json_extract(value_json,'$.owner_id')='local' AND json_extract(value_json,'$.summary.ticker')=?
      ORDER BY created DESC, id DESC LIMIT 30`).all(ticker);
    if (!runs.length && !id) return ok({runs});
    const selected = id ?? runs[0].id;
    const row = db.prepare(`SELECT value_json FROM prism_records WHERE table_name='prism_simulation_runs'
      AND record_key=? AND length(CAST(value_json AS BLOB)) <= 16000000`).get(JSON.stringify([selected]));
    const run = row && JSON.parse(row.value_json);
    if (!run || run.synthetic || run.result?.synthetic || run.id !== selected || run.owner_id !== 'local' || run.summary?.ticker !== ticker)
      return {status: 404, body: {state: 'unavailable'}};
    if (!runs.some(row=>row.id===selected))
      runs.push({id:selected,...pick(run.summary,'name start end count net'),created:run.created_at});
    for (const item of runs) if (!Number.isFinite(item.net)) delete item.net;
    const {result, summary} = run;
    const account = accountSnapshot(db,ticker,selected);
    const store = result?.agentComparison || result?.orderPlanComparison ? await verifiedMarketStore(read, Date.now()) : null;
    if (view === 'live-policy') {
      const ledger = replay(result, summary, store);
      const close = list(result.metrics?.dailyEquity).at(-1);
      const end = close?.date ?? summary.end;
      return ok({runs, selected, account, policy: ledger.policy, end,
        close: close && pick(close, 'date shares stockValue equity cash'),
        orders: ledger.orders?.filter(order => order.date === end),
        decisions: ledger.decisions.filter(record => record.target_date === end)});
    }
    const series = result?.series?.length ? result.series : result?.datasetId && summary.start && summary.end
      ? dataset(db, ticker, result.datasetId) : [];
    return ok({runs, selected, account, ...replay(result, summary, store), series: prices(series, summary.start, summary.end)});
  }, root);
}
