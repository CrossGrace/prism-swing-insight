import {timestamp} from './v3-market.mjs';

export const LUNA_MODEL = 'gpt-6-luna';
export const LUNA_EFFORT = 'max';
const MINUTE = 60_000;
const ACTIONS = {
  market: new Set(['KEEP', 'PAUSE', 'WIDEN']),
  buy: new Set(['KEEP', 'PAUSE', 'REDUCE', 'WIDEN']),
  sell: new Set(['KEEP', 'TIGHTEN']),
};
const TRIGGERS = {
  market: new Set(['SESSION_OPEN', 'MARKET_CHANGE']), buy: new Set(['BUY_REVIEW']), sell: new Set(['POSITION_REVIEW']),
};
const MAX_AGE = 60 * MINUTE;
const MAX_LATENCY = MINUTE;

export function experienceTimeline(records = []) {
  if (!Array.isArray(records) || records.length > 4096) throw new Error('경험 기록 배열을 확인하세요.');
  const seen = new Set();
  const timeline = records.map(row => {
    const {id, ticker, closedAt, availableAt, netPct, reason} = row ?? {};
    const closed = timestamp(closedAt);
    const available = timestamp(availableAt);
    if (typeof id !== 'string' || !id.trim() || id.length > 128 || seen.has(id)
        || !['010060', '010120'].includes(ticker) || !(closed <= available)
        || typeof reason !== 'string' || !reason.trim() || reason.length > 120 || !Number.isFinite(netPct)) {
      throw new Error('경험 기록 식별자·종목·청산 시각을 확인하세요.');
    }
    seen.add(id);
    return {id, ticker, closedAt, availableAt, netPct, reason, available};
  }).sort((a, b) => a.available - b.available);
  return (asOf, ticker) => timeline.filter(row => row.ticker === ticker && row.available <= asOf).slice(-5)
    .map(({available, ...row}) => row);
}

const marketSupport = new Set(['KOSPI_MINUTE', 'KOSDAQ_MINUTE', 'KOSPI_DAILY', 'KOSDAQ_DAILY', 'STOCK_SECTOR', 'SEMICONDUCTORS',
  'SECTOR_DAILY', 'CHIPS_DAILY', 'RATE_DECISION', 'SP500', 'NASDAQ', 'US10Y', 'KRWUSD', 'FOREIGN_FLOW', 'INSTITUTION_FLOW']);

export function decisionTimeline(rows, ticker, snapshot, memories) {
  if (!Array.isArray(rows) || rows.length > 4096) throw new Error('Agentic 판단 기록 배열을 확인하세요.');
  const ids = new Set(), requestKeys = new Set();
  const accepted = [], audit = [];
  for (const row of rows) {
    if (row?.ticker !== ticker) continue;
    const {id, role, trigger, asOf, requestedAt, completedAt, expiresAt, status, action, evidenceIds,
      memoryIds, usesMemory, apiCostKrw, model, effort} = row;
    const asOfMs = timestamp(asOf), sent = timestamp(requestedAt), completed = timestamp(completedAt);
    const expiry = timestamp(expiresAt);
    const key = JSON.stringify([role, usesMemory, asOfMs, trigger]);
    const isSession = Number.isFinite(asOfMs) && Number.isFinite(sent) && Number.isFinite(completed) && Number.isFinite(expiry)
      && [completed, expiry].every(at => new Date(at + 9 * 3600000).toISOString().slice(0, 10)
        === new Date(asOfMs + 9 * 3600000).toISOString().slice(0, 10));
    let reason = null;
    if (typeof id !== 'string' || !id.trim() || id.length > 128 || ids.has(id) || requestKeys.has(key)) reason = 'DUPLICATE_OR_INVALID_ID';
    else if (!Object.hasOwn(ACTIONS, role) || !TRIGGERS[role].has(trigger) || model !== LUNA_MODEL || effort !== LUNA_EFFORT
        || typeof usesMemory !== 'boolean' || !(asOfMs <= sent) || !['OBSERVED', 'TIMEOUT', 'ERROR'].includes(status)
        || (apiCostKrw !== null && (!Number.isFinite(apiCostKrw) || apiCostKrw < 0))) reason = 'INVALID_ENVELOPE';
    else if (!isSession || !(sent <= completed && completed < expiry)
        || completed - asOfMs > MAX_LATENCY || expiry - asOfMs > MAX_AGE) reason = 'TIMING_OR_ACTION';
    else if (status !== 'OBSERVED') reason = status;
    else if (!ACTIONS[role].has(action)) reason = 'TIMING_OR_ACTION';
    else {
      const evidence = Object.values(snapshot(asOfMs, ticker).evidence);
      const memory = memories(asOfMs, ticker);
      if (!Array.isArray(evidenceIds) || evidenceIds.length > 12
          || !evidenceIds.every(id => evidence.some(row => row.id === id))
          || (action !== 'KEEP' && !evidence.some(item => evidenceIds.includes(item.id) &&
            (marketSupport.has(item.series) || (['REDUCE', 'TIGHTEN'].includes(action) && item.series === 'STOCK_RETURN_5M'))))
          || !Array.isArray(memoryIds) || memoryIds.length > 5 || usesMemory !== (memoryIds.length > 0)
          || !memoryIds.every(id => memory.some(row => row.id === id))) reason = 'INSUFFICIENT_OR_FUTURE_EVIDENCE';
    }
    if (typeof id === 'string') ids.add(id);
    requestKeys.add(key);
    if (!reason || reason === 'ERROR' || reason === 'TIMEOUT') {
      accepted.push({...row, action: reason ? 'KEEP' : action, sent, completed, expiry});
    }
    audit.push({id, role, usesMemory, reportAt: requestedAt, status: reason ?? 'OBSERVED',
      apiCostKrw: Number.isFinite(apiCostKrw) && apiCostKrw >= 0 ? apiCostKrw : null,
      action: reason ? null : action, evidenceIds: reason ? [] : evidenceIds,
      ...(['ERROR', 'TIMEOUT'].includes(reason) && /^[A-Z0-9_]{1,48}$/.test(row.failure) ? {failure: row.failure} : {})});
  }
  accepted.sort((a, b) => a.completed - b.completed);
  return {accepted, audit};
}

export function activeDecision(accepted, role, useMemory, at) {
  const current = accepted.findLast(row => row.role === role && row.completed <= at && row.usesMemory === useMemory);
  return current?.status === 'OBSERVED' && at < current.expiry ? current : null;
}

export function marketRules(snapshot) {
  if (snapshot.regime === 'CRISIS') return 'PAUSE';
  if (['BEAR', 'SECTOR_ROTATION'].includes(snapshot.regime) || snapshot.cause === 'RATE_INCREASE') return 'WIDEN';
  return 'KEEP';
}
