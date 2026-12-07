import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {parseArgs} from 'node:util';
import {POINT_A} from '../dashboard/swing/policy-lab/runtime/point-a.mjs';
import {compareRestingDepths, runV4Study} from '../dashboard/swing/policy-lab/runtime/v4-study.mjs';

const {positionals: [dataset, evidence, ...extra], values} = parseArgs({
  allowPositionals: true,
  options: {verify: {type: 'boolean'}, scope: {type: 'string'}, mock: {type: 'boolean'}, depth: {type: 'string'}, 'search-depth': {type: 'boolean'}, 'archive-arm': {type: 'string', default: 'B05'}},
});
if (!dataset || extra.length) throw new Error('Usage: node tools/run_swing_v4_study.mjs DATASET [EVIDENCE] [--verify]');
const read = file => JSON.parse(readFileSync(file, 'utf8'));
const {version, ticker, validationStart, sessions} = read(dataset);
const source = {version, ticker, validationStart, sessions};
const datasetId = createHash('sha256').update(JSON.stringify(source)).digest('hex');
if (values.verify && datasetId !== POINT_A.dataset.id) throw new Error('POINT_A_DATASET_MISMATCH');
if (values['search-depth']) {
  if (evidence || values.verify || values.scope || values.mock || values.depth) {
    throw new Error('Depth search runs its own fixed historical windows and scenarios.');
  }
  console.log(JSON.stringify({...compareRestingDepths(source), datasetId}, null, 2));
  process.exit(0);
}
const inputs = evidence ? read(evidence) : {};
const decisions = inputs.providerDecisions?.filter(row => values.mock || row.sourceArm === values['archive-arm']);
const report = runV4Study(source, {market: inputs.market, decisions,
  restingDepth: values.depth === undefined ? undefined : Number(values.depth), mode: values.mock ? 'mock' : 'replay', scope: values.verify ? 'all' : values.scope});
if (values.verify) {
  const baseline = report.rows.find(row => row.id === 'SIGNAL_OFF');
  if (report.sessions !== POINT_A.dataset.sessions || baseline.ledger.trades.length !== POINT_A.completedTrades
      || Math.abs(baseline.metrics.liquidatedNet - POINT_A.netPct) > 1e-8) throw new Error('POINT_A_REPLAY_MISMATCH');
}
console.log(JSON.stringify({...report, datasetId, pointAReproduced: Boolean(values.verify)}, null, 2));
