import {readFileSync} from 'node:fs';
import {marketTimeline, openTime, timestamp} from '../dashboard/swing/policy-lab/runtime/v3-market.mjs';
import {prepareReplay} from '../dashboard/swing/policy-lab/runtime/market.mjs';
import {digest} from './swing-forward/protocol.mjs';

const [, , date, datasetFile, ...captures] = process.argv;
if (!/^\d{4}-\d{2}-\d{2}$/.test(date ?? '') || !datasetFile || !captures.length) {
  throw new Error('Usage: capture_swing_v3_forward.mjs <KST date> <dataset.json> <intraday capture.json> [...]');
}
const read = path => {
  const bytes = readFileSync(path);
  if (bytes.length > 20_000_000) throw new Error('Input exceeds 20 MB.');
  return JSON.parse(bytes);
};
const dataset = read(datasetFile);
prepareReplay(dataset);
const tape = dataset.sessions.find(row => row[0] === date);
if (!tape) throw new Error('Missing KIS session.');
const market = new Map();
const decisions = new Map();
const remember = (index, row) => {
  if (index.has(row.id) && digest(index.get(row.id)) !== digest(row)) throw new Error('Capture identity conflict.');
  index.set(row.id, row);
};
for (const filename of captures) {
  const capture = read(filename);
  for (const row of capture.market ?? []) {
    if (row.historicalOnly === true || row.provider === 'TIME_MACHINE') continue;
    remember(market, row);
  }
  for (const row of capture.decisions ?? []) {
    if (row.archiveReplay === true || row.ticker !== dataset.ticker
        || timestamp(row.asOf) < openTime(date, 8 * 60) || timestamp(row.asOf) >= openTime(date, 24 * 60)) continue;
    remember(decisions, row);
  }
}
const marketRows = [...market.values()];
marketTimeline(marketRows);
if (!['KOSPI_MINUTE', 'KOSDAQ_MINUTE'].every(series => marketRows.some(row => row.series === series
    && timestamp(row.availableAt) >= openTime(date, 9 * 60)
    && timestamp(row.availableAt) < openTime(date, 24 * 60)))) {
  throw new Error('Both KIS intraday index captures are required.');
}
// The forward ledger validates the precise close and the immutable plan before accepting this input.
const source = 'KIS supplied session SHA-256 ' + digest(tape);
console.log(JSON.stringify({date, source, bars: tape[1], market: marketRows, decisions: [...decisions.values()]}));
