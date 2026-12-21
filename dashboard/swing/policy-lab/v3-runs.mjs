import {BENCHMARK_CAPITAL, FIXED, M11, SCENARIOS} from './runtime/v3-terms.mjs';

export const providerStatuses = {
  REPLAYED: '재생 완료', INSUFFICIENT_INPUT: '자료 부족',
  HISTORICAL_CONTEXT_ONLY: '과거 시황만 확보', RETROSPECTIVE_ONLY: '사후 모델 재생',
};

// Keep archived experiment identifiers and model metadata intact.
export const experimentLabel = label => label.replace(/\bLuna\b/g, 'Agentic');

export function providerRuns(ticker, [start, end], rows) {
  return rows.map(({id, label, status, net, coverage, observations, ledger, decisions, apiCostKrw}) => {
    const baseline = id === 'S00';
    const policy = ledger?.policy ?? {...(baseline ? M11 : FIXED), slip: SCENARIOS[0].slip};
    const name = id + ' · ' + experimentLabel(label);
    return {
      summary: {ticker, name, start, end, scope: 'validation', count: ledger?.trades?.length ?? null,
        net, origin: 'V3 · ' + providerStatuses[status]},
      result: {version: 2, policy, metrics: ledger?.metrics ?? {initialCapital: BENCHMARK_CAPITAL},
        trades: ledger?.trades ?? [], events: ledger?.events ?? [], orders: ledger?.orders,
        provider: {id, status, coverage, observations, apiCostKrw, net, hasLedger: Boolean(ledger),
          hasTrades: Array.isArray(ledger?.trades), hasEvents: Array.isArray(ledger?.events),
          decisions: decisions ?? []}},
    };
  });
}

async function loadReferenceRuns(filename, prefix) {
  const response = await fetch(new URL(filename, import.meta.url));
  if (!response.ok) throw new Error('기존 V3 실행 기록을 불러올 수 없습니다.');
  const {rows, ticker, period, recordedAt} = await response.json();
  const saved = providerRuns(ticker, period, rows).map(run => ({
    ...run, id: prefix + run.result.provider.id, created_at: recordedAt, reference: true,
  }));
  return saved;
}

export async function loadRecordedProviderRuns() {
  const saved = await loadReferenceRuns('./v3-provider-reference.json', 'v3-');
  try {
    saved.unshift(...await loadReferenceRuns('./v3-history-reference.json', 'v3-m70-'));
  } catch {
    // Existing V3 records remain available when a previous dashboard has no M70 publication.
  }
  try {
    const legacy = JSON.parse(localStorage.getItem('prism-v3-provider-history-v1'));
    for (const entry of Array.isArray(legacy) ? legacy : []) {
      if (!Array.isArray(entry?.rows) || !Array.isArray(entry.period) || !Number.isFinite(entry.savedAt)) continue;
      saved.push(...providerRuns(entry.ticker, entry.period, entry.rows).map(run => ({
        ...run, id: 'v3-' + entry.savedAt + '-' + run.result.provider.id,
        created_at: new Date(entry.savedAt).toISOString(), reference: true,
      })));
    }
  } catch {
    // Archived results are still available when browser storage is unavailable.
  }
  return saved;
}

export const OCI_STUDY_DATASET = 'a3ec982832b865d4ac48355320530cdd41da38debbfa9f397964d31659c28ff2';
