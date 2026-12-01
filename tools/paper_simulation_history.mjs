import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';

const candidates = new Set(['first-retest', 'daily-cap']);

export function paperHistoryRows(report) {
  if (report.status !== 'replayed' || report.smoke !== false || report.ticker !== '010060'
      || report.startDate !== '2026-12-02' || report.sessions?.[0] !== report.startDate
      || !/^[a-f0-9]{64}$/.test(report.datasetId) || report.runs?.length !== 4) {
    throw new Error('Expected four forward OCI paper simulations with a complete dataset.');
  }
  const end = report.sessions.at(-1);
  const variants = new Set();
  return report.runs.map(run => {
    const {policy, trades, events, netPnl, ...metrics} = run;
    const variant = policy.id + ':' + policy.slip;
    if (!candidates.has(policy.id) || ![10, 20].includes(policy.slip) || variants.has(variant)
        || !Array.isArray(trades) || !Array.isArray(events) || !Number.isFinite(netPnl)
        || metrics.initialCapital !== 10_000_000 || !Number.isFinite(metrics.net)) {
      throw new Error('Unexpected OCI paper simulation output.');
    }
    variants.add(variant);
    const digest = createHash('sha256').update('oci-paper-v1:' + end + ':' + variant).digest('hex');
    const id = digest.slice(0, 8) + '-' + digest.slice(8, 12) + '-4' + digest.slice(13, 16)
      + '-8' + digest.slice(17, 20) + '-' + digest.slice(20, 32);
    const liquidatedNet = netPnl / metrics.initialCapital * 100;
    return {id, summary: {ticker: report.ticker, name: policy.name + ' · 슬리피지 ' + policy.slip + 'bp',
      start: report.startDate, end, scope: 'all', origin: '정기 모의운용', count: trades.length, net: liquidatedNet},
    result: {version: 2, datasetId: report.datasetId, policy, metrics: {...metrics, liquidatedNet},
      trades, events, series: [], historySource: {kind: 'paper-replay'}}};
  });
}

if (process.argv[2]) {
  process.stdout.write(JSON.stringify(paperHistoryRows(JSON.parse(readFileSync(process.argv[2], 'utf8')))) + '\n');
}
