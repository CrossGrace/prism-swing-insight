import {readDashboardSnapshot} from '../../tools/prism_local_store.mjs';
import {verifiedMarketStore} from '../../tools/local_market_intelligence_intake.mjs';
import {MACRO, REPORTS, ARCHIVE} from '../../tools/market_intelligence_tables.mjs';
import {DECISIONS} from '../../tools/agent_daily_decisions.mjs';
import {agentDecisionId} from '../../dashboard/swing/policy-lab/runtime/agentic-decisions.mjs';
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
  ...pick(row.opinion, 'action rationale'), adjustment: row.adjustment ? policy(row.adjustment) : null});

function reportSection(row) {
  const section = pick(row, 'title summary');
  if (Object.hasOwn(SECTIONS, row.id)) section.title = SECTIONS[row.id];
  section.sources = list(row.sources).slice(0, 6).map(source => {
    // Display attribution without sending a request or exposing URL parameters.
    const url = URL.parse(source?.url);
    const host = url?.protocol === 'https:' && !url.username && !url.password ? url.hostname : null;
    return {...pick(source, 'title source date'), host};
  });
  return section;
}

function intelligence(store, ticker) {
  const latest = {order: 'report_date.desc,captured_at.desc,stage.desc', limit: 1};
  const [report] = store(REPORTS, {...latest, ticker: 'eq.' + ticker});
  const [archive] = store(ARCHIVE, {...latest, ticker: 'eq.' + ticker});
  const [macro] = store(MACRO, {...latest, phase: 'in.(preopen,late,reconstructed)'});
  return {
    report: report && !report.synthetic ? {...pick(report, 'report_date collected_at available_at phase provider'),
      sections: list(report.sections).slice(0, 16).map(reportSection)} : undefined,
    macro: macro && !macro.synthetic ? {...pick(macro, 'report_date captured_at available_at phase'),
      items: list(macro.executive_summary?.items).slice(0, 16).map(row => pick(row, 'text'))} : undefined,
    archive: archive && !archive.synthetic ? pick(archive, 'report_date cutoff_at reconstructed_at') : undefined,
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
    orders: rows(result.orders, 'id date time activeMinute side stage limit weight status reason fillTime reductionPct', 'order'),
    fills: rows(result.events, 'id campaignId date time side price shares reason strategy sharesHeld', 'fill'),
    exits: rows(result.trades, 'id exitDate exit sell shares reason strategy', 'exit'),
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
  const review = ['live-policy', 'paper-policy'].includes(view);
  if (!TICKERS.has(ticker) || !review && !['live-status', 'market-intelligence', 'agentic-decision'].includes(view)
      || id !== null && (!review || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id))
      || query.size !== (id === null ? 2 : 3)) return {status: 400, body: {state: 'invalid'}};
  return readDashboardSnapshot(async (db, read) => {
    const ok = body => ({status: 200, body: {view, ticker, ...body}});
    if (view === 'live-status') return ok({series: prices(dataset(db, ticker, null))});
    if (!review) {
      const store = await verifiedMarketStore(read, Date.now());
      if (view === 'market-intelligence') return ok(intelligence(store, ticker));
      return ok({decisions: store(DECISIONS, {ticker: 'eq.' + ticker, order: 'target_date.desc', limit: 30}).filter(row => !row.synthetic).map(decision)});
    }
    // Project summaries in SQLite. Never materialize the entire replay archive in JS.
    const runs = db.prepare(`SELECT json_extract(value_json,'$.id') id,
      json_extract(value_json,'$.summary.name') name, json_extract(value_json,'$.created_at') created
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
    const {result, summary} = run;
    if (view === 'live-policy') return ok({runs, selected, policy: policy(result?.policy)});
    const store = result?.agentComparison || result?.orderPlanComparison ? await verifiedMarketStore(read, Date.now()) : null;
    const series = result?.series?.length ? result.series : result?.datasetId && summary.start && summary.end
      ? dataset(db, ticker, result.datasetId) : [];
    return ok({runs, selected, ...replay(result, summary, store), series: prices(series, summary.start, summary.end)});
  }, root);
}
