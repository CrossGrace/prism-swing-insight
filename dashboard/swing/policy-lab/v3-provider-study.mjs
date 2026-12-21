import {runV3Study} from './runtime/v3-study.mjs';
import {timestamp} from './runtime/v3-market.mjs';

export const SOURCE_ARMS = [
  ['S00', 'KIS 가격 · 규칙', []],
  ['S01', 'KIS 가격·시황 · Luna', ['KIS']],
  ['S02', '네이버 시황 · Luna', ['KIS', 'NAVER']],
  ['S03', 'Perplexity 시황 · Luna', ['KIS', 'PERPLEXITY']],
  ['S04', '네이버·Perplexity 시황 · Luna', ['KIS', 'NAVER', 'PERPLEXITY']],
  ['S05', 'Gemini 시황 · Luna', ['KIS', 'GEMINI']],
  ['S06', 'Time Machine 시황 · Luna', ['KIS', 'TIME_MACHINE']],
];

export function providerMetrics(receipts = []) {
  if (!Array.isArray(receipts) || receipts.length > 4000) throw new Error('시황 공급자 호출 기록을 확인하세요.');
  const byProfile = new Map();
  const seen = new Set();
  for (const receipt of receipts) {
    if (typeof receipt?.id !== 'string' || seen.has(receipt.id)) continue;
    seen.add(receipt.id);
    const {provider, profile, latencyMs, costUsd, status} = receipt;
    if (!['KIS', 'NAVER', 'PERPLEXITY', 'GEMINI', 'TIME_MACHINE'].includes(provider)
        || typeof profile !== 'string' || profile.length > 40) continue;
    const id = provider + '/' + profile;
    const aggregate = byProfile.get(id) ?? {id, calls: 0, failures: 0, cost: 0, costKnown: 0, missing: 0, latencies: []};
    if (status === 'NOT_CONFIGURED') aggregate.missing++;
    else {
      aggregate.calls++;
      if (status !== 'OK' && status !== 'NO_EVIDENCE') aggregate.failures++;
    }
    if (Number.isFinite(costUsd) && costUsd >= 0) {
      aggregate.cost += costUsd;
      aggregate.costKnown++;
    }
    if (Number.isFinite(latencyMs) && latencyMs >= 0) aggregate.latencies.push(latencyMs);
    byProfile.set(id, aggregate);
  }
  return [...byProfile.values()].map(({latencies, cost, ...row}) => ({
    ...row, p95Ms: latencies.sort((a, b) => a - b)[Math.ceil(latencies.length * .95) - 1] ?? null,
    costUsd: row.calls && row.costKnown === row.calls ? cost : null,
  }));
}

export function providerStudy(source, evidence, reference, policyId = '') {
  const period = reference.windows.validation.period;
  const lower = Date.parse(period[0] + 'T00:00:00+09:00');
  const upper = Date.parse(period[1] + 'T00:00:00+09:00') + 86400000;
  const {market = [], providerDecisions = [], experience = [], marketProviderReceipts = []} = evidence;
  if (!Array.isArray(providerDecisions) || providerDecisions.length > 4096) throw new Error('공급자별 Agentic 원장을 확인하세요.');
  if (policyId && !SOURCE_ARMS.some(([id]) => id !== 'S00' && id === policyId)) {
    throw new Error('공급자 정책을 확인하세요.');
  }
  const arms = policyId ? SOURCE_ARMS.filter(([id]) => id === 'S00' || id === policyId) : SOURCE_ARMS;
  const rows = arms.map(([id, label, providers]) => {
    const known = market.filter(row => providers.includes(row.provider)
      && (row.ticker === undefined || row.ticker === source.ticker));
    const observed = (row, stamp) => {
      const time = timestamp(row[stamp]);
      return lower <= time && time < upper;
    };
    const recent = known.filter(row => observed(row, 'availableAt'));
    const required = id === 'S04' ? ['NAVER', 'PERPLEXITY'] : providers.slice(-1);
    const coveredProviders = new Set(recent.map(row => row.provider));
    const coverage = new Set(recent.filter(row => required.includes(row.provider))
      .map(row => new Date(timestamp(row.availableAt) + 9 * 3600000).toISOString().slice(0, 10))).size;
    if (id === 'S00') {
      const baseline = reference.windows.validation.rows.find(row => row.id === 'M11').scenarios[0];
      return {id, label, status: 'REPLAYED', net: baseline.liquidatedNet, coverage: null, ledger: baseline.ledger};
    }
    const candidate = providerDecisions.filter(row => {
      if (row.sourceArm !== id || !observed(row, 'completedAt')) return false;
      if (id !== 'S06') return row.archiveReplay !== true;
      return row.archiveReplay === true && timestamp(row.responseReceivedAt) >= upper
        && timestamp(row.completedAt) - timestamp(row.asOf) === row.simulatedLatencyMs;
    });
    if (!coverage || !required.every(provider => coveredProviders.has(provider)) || !candidate.length) {
      return {id, label, status: id === 'S06' && coverage ? 'HISTORICAL_CONTEXT_ONLY' : 'INSUFFICIENT_INPUT',
        net: null, coverage, observations: candidate.length};
    }
    const study = runV3Study(source, {market: known, decisions: candidate, experience, ledgerArm: 'V3-E05'});
    const scenario = study.windows.validation.rows.find(row => row.id === 'V3-E05').scenarios[0];
    const replayed = scenario.status === 'REPLAYED';
    const byDecision = new Map(candidate.map(row => [row.id, row]));
    const byEvidence = new Map(known.map(row => [row.id, row]));
    const applied = new Set(scenario.affectedDecisions);
    return {id, label, status: replayed && id === 'S06' ? 'RETROSPECTIVE_ONLY' : scenario.status,
      net: replayed ? (id === 'S06' ? scenario.liquidatedNet : scenario.afterApiNet) : null,
      beforeApiNet: replayed ? scenario.liquidatedNet : null, coverage, observations: scenario.observed,
      ledger: scenario.ledger, apiCostKrw: id === 'S06' ? null : scenario.apiCostKrw,
      decisions: study.audit.map(row => {
        const input = byDecision.get(row.id);
        return {...row, model: input?.model, completedAt: input?.completedAt,
          applied: applied.has(row.id), evidence: row.evidenceIds.map(id =>
            byEvidence.get(id)).filter(Boolean).map(({id, source, series, value, availableAt}) =>
            ({id, source, series, value, availableAt}))};
      })};
  });
  return {rows, api: providerMetrics(marketProviderReceipts)};
}
