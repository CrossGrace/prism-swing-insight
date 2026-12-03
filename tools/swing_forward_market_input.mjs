import {readFileSync} from 'node:fs';
import {pathToFileURL} from 'node:url';
import {prepareReplay} from '../dashboard/swing/policy-lab/replay.mjs';
import {continuousSessionBounds} from '../dashboard/swing/policy-lab/runtime/market.mjs';
import {digest, isDate} from './swing-forward/protocol.mjs';

export function forwardMarketInput(dataset, day) {
  if (dataset?.ticker !== '010060' || !isDate(day)) throw new Error('Provide an OCI dataset and a valid KST session date.');
  prepareReplay(dataset);
  const tape = dataset.sessions.find(row => row[0] === day);
  const bounds = tape && continuousSessionBounds(tape[1]);
  if (!bounds || tape[1].at(-1)[0] !== String(Math.floor(bounds.last / 60)) + '1900') {
    throw new Error('The requested date does not have a completed market session in this dataset.');
  }
  return {day, bars: tape[1], source: 'OCI supplied session SHA-256 ' + digest(tape)};
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , file, day, extra] = process.argv;
  if (!file || !day || extra) throw new Error('Usage: node tools/swing_forward_market_input.mjs <oci-dataset.json> <YYYY-MM-DD>');
  const raw = readFileSync(file);
  if (raw.byteLength > 4_000_000) throw new Error('Dataset exceeds 4 MB.');
  console.log(JSON.stringify(forwardMarketInput(JSON.parse(raw), day)));
}
